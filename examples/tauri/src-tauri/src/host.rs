use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

pub type Result<T> = std::result::Result<T, &'static str>;
pub const MAX_BYTES: usize = 128 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalMode {
    AskUser,
    FullAccess,
}
impl ApprovalMode {
    pub fn parse(value: Option<&str>) -> Result<Self> {
        match value {
            None | Some("ask-user") => Ok(Self::AskUser),
            Some("full-access") => Ok(Self::FullAccess),
            _ => Err("INVALID_APPROVAL_MODE"),
        }
    }
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn identifier(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.is_empty() && s.len() <= 256)
}
fn exact(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
    })
}
pub fn bounded(value: &Value) -> bool {
    serde_json::to_vec(value).is_ok_and(|bytes| bytes.len() <= MAX_BYTES)
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Session {
    pub id: String,
    pub subject: String,
    pub expires_at: u64,
}
impl Session {
    fn valid(&self, time: u64) -> bool {
        !self.id.is_empty()
            && self.id.len() <= 256
            && !self.subject.is_empty()
            && self.subject.len() <= 256
            && self.expires_at > time
            && self.expires_at <= 9_007_199_254_740_991
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub status: String,
    pub last_seen_at: String,
}
#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
    pub devices: Vec<Device>,
    pub version: u64,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Context {
    pub session: Session,
    pub operation_id: String,
    pub node_id: String,
    pub node_instance_id: String,
    pub action_id: String,
    pub expected_revision: Option<u64>,
    pub idempotency_key: Option<String>,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveInput {
    pub id: String,
    pub expected_version: u64,
    pub context: Context,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HumanInput {
    pub id: String,
    pub expected_version: u64,
}
#[derive(Clone, Debug, Serialize)]
pub struct Removed {
    pub result: Value,
    pub snapshot: Snapshot,
}
#[derive(Clone, Copy, Debug, PartialEq)]
enum Approval {
    Pending,
    Prompting,
    Denied,
    Approved,
    Consumed,
}
#[derive(Clone)]
struct DeleteRecord {
    session: Session,
    request: Value,
    version: u64,
    expires_at: u64,
    operation_id: Option<String>,
    approval: Approval,
    result: Option<Value>,
}
struct Pending {
    envelope: Value,
    session: Session,
    delete_key: Option<String>,
    expires_at: u64,
}

pub struct Host {
    pub approval_mode: ApprovalMode,
    pub generation: u64,
    pub instance_id: Option<String>,
    pub connected: bool,
    devices: Vec<Device>,
    version: u64,
    sessions: HashMap<String, Session>,
    pending: HashMap<String, Pending>,
    records: HashMap<String, DeleteRecord>,
    deleted: HashMap<String, (String, u64, Value)>,
    since: u64,
    count: u64,
    human_count: u64,
}
impl Host {
    pub fn new(approval_mode: ApprovalMode) -> Self {
        let fixture: Value = serde_json::from_str(include_str!("../../../fixtures/devices.json"))
            .expect("valid fixture");
        Self {
            approval_mode,
            generation: 0,
            instance_id: None,
            connected: false,
            devices: serde_json::from_value(fixture["devices"].clone()).expect("valid devices"),
            version: 0,
            sessions: HashMap::new(),
            pending: HashMap::new(),
            records: HashMap::new(),
            deleted: HashMap::new(),
            since: 0,
            count: 0,
            human_count: 0,
        }
    }
    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            devices: self.devices.clone(),
            version: self.version,
        }
    }
    pub fn reset(&mut self) {
        self.generation += 1;
        self.instance_id = None;
        self.connected = false;
        self.sessions.clear();
        self.pending.clear();
        self.records.clear();
    }
    pub fn bind(&mut self, instance_id: String) -> Result<u64> {
        if !identifier(&json!(instance_id)) {
            return Err("INVALID_REQUEST");
        }
        self.reset();
        self.instance_id = Some(instance_id);
        Ok(self.generation)
    }
    fn active(&self, session: &Session, time: u64) -> bool {
        self.connected
            && session.valid(time)
            && self.sessions.values().any(|value| value == session)
    }
    fn key(session: &Session, key: &str) -> String {
        serde_json::to_string(&(session, key)).expect("JSON identity")
    }
    fn sweep(&mut self, time: u64) {
        self.pending.retain(|_, value| value.expires_at > time);
        self.records.retain(|_, value| {
            value.expires_at > time
                && value.session.valid(time)
                && self
                    .sessions
                    .values()
                    .any(|session| session == &value.session)
        });
    }
    pub fn observe(&mut self, message: &Value, time: u64) -> Result<()> {
        if !bounded(message) {
            return Err("RESOURCE_LIMIT");
        }
        self.sweep(time);
        if message["type"] == "sessions" {
            if !exact(message, &["type", "connections"]) {
                return Err("INVALID_MESSAGE");
            }
            let connections = message["connections"].as_array().ok_or("INVALID_MESSAGE")?;
            if connections.len() > 16 {
                return Err("RESOURCE_LIMIT");
            }
            let mut sessions = HashMap::new();
            for entry in connections {
                if !exact(entry, &["connectionId", "session"])
                    || !identifier(&entry["connectionId"])
                {
                    return Err("INVALID_MESSAGE");
                }
                let session: Session = serde_json::from_value(entry["session"].clone())
                    .map_err(|_| "INVALID_MESSAGE")?;
                if !session.valid(time) {
                    return Err("SESSION_REVOKED");
                }
                let id = entry["connectionId"].as_str().unwrap().to_owned();
                if self
                    .sessions
                    .get(&id)
                    .is_some_and(|previous| previous != &session)
                    || sessions.insert(id, session).is_some()
                {
                    return Err("INVALID_MESSAGE");
                }
            }
            self.sessions = sessions;
            self.sweep(time);
            return Ok(());
        }
        if !self.connected
            || !exact(
                message,
                &[
                    "type",
                    "id",
                    "connectionId",
                    "instanceId",
                    "method",
                    "request",
                ],
            )
            || message["type"] != "request"
            || !identifier(&message["id"])
            || !["describe", "query", "execute", "getOperation", "changes"]
                .contains(&message["method"].as_str().unwrap_or(""))
            || message["instanceId"].as_str() != self.instance_id.as_deref()
            || message["request"]["instanceId"] != message["instanceId"]
            || !identifier(&message["request"]["requestId"])
        {
            return Err("INVALID_MESSAGE");
        }
        let session = self
            .sessions
            .get(message["connectionId"].as_str().ok_or("INVALID_MESSAGE")?)
            .cloned()
            .ok_or("SESSION_REVOKED")?;
        if !self.active(&session, time) {
            return Err("SESSION_REVOKED");
        }
        if time.saturating_sub(self.since) >= 60_000 {
            self.since = time;
            self.count = 0;
        }
        self.count += 1;
        if self.count > 1200
            || self.pending.len() >= 64
            || self.pending.contains_key(message["id"].as_str().unwrap())
        {
            return Err("RESOURCE_LIMIT");
        }
        let mut delete_key = None;
        let request = &message["request"];
        if message["method"] == "execute"
            && request["actionId"] == "delete"
            && session.subject == "operator"
            && exact(
                request,
                &[
                    "protocolVersion",
                    "requestId",
                    "instanceId",
                    "nodeId",
                    "nodeInstanceId",
                    "actionId",
                    "params",
                    "expectedRevision",
                    "idempotencyKey",
                ],
            )
            && request["protocolVersion"] == "0.1"
            && request["nodeId"] == "devices"
            && identifier(&request["nodeInstanceId"])
            && request["expectedRevision"].as_u64().is_some()
            && identifier(&request["idempotencyKey"])
            && exact(&request["params"], &["id"])
            && identifier(&request["params"]["id"])
        {
            let key = Self::key(&session, request["idempotencyKey"].as_str().unwrap());
            let mut fingerprint = request.clone();
            fingerprint.as_object_mut().unwrap().remove("requestId");
            if let Some(previous) = self.records.get(&key) {
                if previous.request == fingerprint {
                    delete_key = Some(key);
                }
            } else if self.records.len() < 128 {
                self.records.insert(
                    key.clone(),
                    DeleteRecord {
                        session: session.clone(),
                        request: fingerprint,
                        version: self.version,
                        expires_at: (time + 5 * 60_000).min(session.expires_at),
                        operation_id: None,
                        approval: Approval::Pending,
                        result: None,
                    },
                );
                delete_key = Some(key);
            }
        }
        self.pending.insert(
            message["id"].as_str().unwrap().to_owned(),
            Pending {
                envelope: message.clone(),
                session,
                delete_key,
                expires_at: time + 15_000,
            },
        );
        Ok(())
    }
    pub fn response(&mut self, message: &Value, time: u64) -> Result<()> {
        if !bounded(message)
            || !exact(
                message,
                &["type", "id", "connectionId", "instanceId", "response"],
            )
            || message["type"] != "response"
            || !identifier(&message["id"])
        {
            return Err("INVALID_MESSAGE");
        }
        let pending = self
            .pending
            .remove(message["id"].as_str().unwrap())
            .ok_or("STALE_INSTANCE")?;
        let response = &message["response"];
        if pending.expires_at <= time
            || !self.active(&pending.session, time)
            || message["connectionId"] != pending.envelope["connectionId"]
            || message["instanceId"] != pending.envelope["instanceId"]
            || response["instanceId"] != pending.envelope["instanceId"]
            || response["requestId"] != pending.envelope["request"]["requestId"]
            || response["protocolVersion"] != "0.1"
            || response["ok"].as_bool().is_none()
            || response["revision"].as_u64().is_none()
        {
            return Err("INVALID_MESSAGE");
        }
        if let Some(key) = pending.delete_key {
            let operation = &response["data"]["operation"];
            if response["ok"] == true && operation["status"] == "pending_approval" {
                let record = self.records.get_mut(&key).ok_or("STALE_INSTANCE")?;
                if !identifier(&operation["id"])
                    || operation["nodeId"] != record.request["nodeId"]
                    || operation["nodeInstanceId"] != record.request["nodeInstanceId"]
                    || operation["actionId"] != "delete"
                    || record
                        .operation_id
                        .as_deref()
                        .is_some_and(|id| operation["id"].as_str() != Some(id))
                {
                    return Err("INVALID_MESSAGE");
                }
                record.operation_id = operation["id"].as_str().map(str::to_owned);
            }
        }
        let operation = &response["data"]["operation"];
        let missing = pending.envelope["method"] == "getOperation"
            && identifier(&pending.envelope["request"]["operationId"])
            && response["ok"] == false
            && response["error"].is_object()
            && response["error"]["code"] == "NOT_FOUND"
            && response["error"]["message"].as_str().is_some();
        let operation_id = if missing {
            &pending.envelope["request"]["operationId"]
        } else {
            &operation["id"]
        };
        if missing
            || (response["ok"] == true
                && ["failed", "unknown"].contains(&operation["status"].as_str().unwrap_or("")))
        {
            for record in self.records.values_mut() {
                if record.session == pending.session
                    && record.operation_id.as_deref() == operation_id.as_str()
                    && record.approval != Approval::Consumed
                {
                    record.approval = Approval::Denied;
                }
            }
        }
        Ok(())
    }
    fn matching_key(&self, context: &Context, id: &str, time: u64) -> Result<String> {
        if !self.active(&context.session, time) || context.session.subject != "operator" {
            return Err("FORBIDDEN");
        }
        if [
            &context.operation_id,
            &context.node_id,
            &context.node_instance_id,
        ]
        .iter()
        .any(|value| value.is_empty() || value.len() > 256)
            || context
                .idempotency_key
                .as_ref()
                .is_none_or(|value| value.is_empty() || value.len() > 256)
        {
            return Err("FORBIDDEN");
        }
        let key = Self::key(
            &context.session,
            context.idempotency_key.as_deref().ok_or("FORBIDDEN")?,
        );
        let record = self.records.get(&key).ok_or("FORBIDDEN")?;
        if record.session != context.session
            || record.expires_at <= time
            || record.operation_id.as_deref() != Some(&context.operation_id)
            || record.request["nodeId"].as_str() != Some(&context.node_id)
            || record.request["nodeInstanceId"].as_str() != Some(&context.node_instance_id)
            || context.action_id != "delete"
            || context.expected_revision != record.request["expectedRevision"].as_u64()
            || record.request["params"]["id"].as_str() != Some(id)
        {
            return Err("FORBIDDEN");
        }
        Ok(key)
    }
    pub fn prepare_confirmation(
        &mut self,
        request: &Value,
        time: u64,
    ) -> Result<(String, String, u64)> {
        if !bounded(request) || !request.is_object() || !exact(&request["params"], &["id"]) {
            return Err("FORBIDDEN");
        }
        let id = request["params"]["id"].as_str().ok_or("FORBIDDEN")?;
        let expiry = request["expiresAt"].as_u64().ok_or("FORBIDDEN")?;
        let mut fields = request.clone();
        let object = fields.as_object_mut().unwrap();
        object.remove("params");
        object.remove("expiresAt");
        let context: Context = serde_json::from_value(fields).map_err(|_| "FORBIDDEN")?;
        let key = self.matching_key(&context, id, time)?;
        let name = self
            .devices
            .iter()
            .find(|device| device.id == id)
            .map(|device| device.name.clone())
            .ok_or("NOT_FOUND")?;
        let record = self.records.get_mut(&key).unwrap();
        record.expires_at = record.expires_at.min(expiry);
        if record.expires_at <= time
            || record.version != self.version
            || record.approval != Approval::Pending
        {
            return Err("FORBIDDEN");
        }
        record.approval = if self.approval_mode == ApprovalMode::FullAccess {
            Approval::Approved
        } else {
            Approval::Prompting
        };
        Ok((key, format!("{} ({})", name, id), self.generation))
    }
    pub fn finish_confirmation(
        &mut self,
        key: &str,
        generation: u64,
        approved: bool,
        time: u64,
    ) -> bool {
        let Some(record) = self.records.get(key) else {
            return false;
        };
        if generation != self.generation
            || !self.active(&record.session, time)
            || record.expires_at <= time
            || record.version != self.version
            || record.approval != Approval::Prompting
        {
            return false;
        }
        self.records.get_mut(key).unwrap().approval = if approved {
            Approval::Approved
        } else {
            Approval::Denied
        };
        approved
    }
    fn delete(&mut self, id: &str, expected_version: u64, key: &str) -> Result<Removed> {
        if let Some((previous_id, previous_version, result)) = self.deleted.get(key) {
            if previous_id != id || *previous_version != expected_version {
                return Err("IDEMPOTENCY_CONFLICT");
            }
            return Ok(Removed {
                result: result.clone(),
                snapshot: self.snapshot(),
            });
        }
        if self.version != expected_version {
            return Err("CONFLICT");
        }
        if !self.devices.iter().any(|device| device.id == id) {
            return Err("NOT_FOUND");
        }
        if self.deleted.len() >= 128 {
            return Err("RESOURCE_LIMIT");
        }
        self.devices.retain(|device| device.id != id);
        self.version += 1;
        let result = json!({ "deletedId": id });
        self.deleted.insert(
            key.to_owned(),
            (id.to_owned(), expected_version, result.clone()),
        );
        Ok(Removed {
            result,
            snapshot: self.snapshot(),
        })
    }
    pub fn remove(&mut self, input: &RemoveInput, time: u64) -> Result<Removed> {
        let key = self.matching_key(&input.context, &input.id, time)?;
        let record = self.records.get(&key).unwrap();
        if input.expected_version != record.version {
            return Err("CONFLICT");
        }
        if record.approval == Approval::Consumed {
            return Ok(Removed {
                result: record.result.clone().ok_or("FORBIDDEN")?,
                snapshot: self.snapshot(),
            });
        }
        if record.approval != Approval::Approved || record.version != self.version {
            return Err("FORBIDDEN");
        }
        let result = self.delete(&input.id, input.expected_version, &format!("agent:{}", key))?;
        let record = self.records.get_mut(&key).unwrap();
        record.approval = Approval::Consumed;
        record.result = Some(result.result.clone());
        Ok(result)
    }
    pub fn prepare_human(&self, input: &HumanInput) -> Result<(String, u64)> {
        if input.expected_version != self.version {
            return Err("CONFLICT");
        }
        let device = self
            .devices
            .iter()
            .find(|device| device.id == input.id)
            .ok_or("NOT_FOUND")?;
        Ok((format!("{} ({})", device.name, device.id), self.generation))
    }
    pub fn remove_human(&mut self, input: &HumanInput, generation: u64) -> Result<Removed> {
        if generation != self.generation {
            return Err("STALE_INSTANCE");
        }
        self.human_count += 1;
        self.delete(
            &input.id,
            input.expected_version,
            &format!("human:{}:{}", generation, self.human_count),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (Host, Value, Value) {
        let mut host = Host::new(ApprovalMode::AskUser);
        host.bind("runtime-1".into()).unwrap();
        host.connected = true;
        let session = json!({"id":"session-1","subject":"operator","expiresAt":1000000});
        host.observe(&json!({"type":"sessions","connections":[{"connectionId":"connection-1","session":session}]}), 1).unwrap();
        let request = json!({"protocolVersion":"0.1","requestId":"request-1","instanceId":"runtime-1","nodeId":"devices","nodeInstanceId":"node-1","actionId":"delete","params":{"id":"dev-wj-001"},"expectedRevision":2,"idempotencyKey":"key-1"});
        host.observe(&json!({"type":"request","id":"bridge-1","connectionId":"connection-1","instanceId":"runtime-1","method":"execute","request":request}), 2).unwrap();
        let response = json!({"type":"response","id":"bridge-1","connectionId":"connection-1","instanceId":"runtime-1","response":{"protocolVersion":"0.1","requestId":"request-1","instanceId":"runtime-1","revision":2,"ok":true,"data":{"operation":{"id":"op-1","nodeId":"devices","nodeInstanceId":"node-1","actionId":"delete","status":"pending_approval"}}}});
        let confirmation = json!({"session":session,"operationId":"op-1","nodeId":"devices","nodeInstanceId":"node-1","actionId":"delete","expectedRevision":2,"idempotencyKey":"key-1","params":{"id":"dev-wj-001"},"expiresAt":50000});
        (host, response, confirmation)
    }
    fn input(confirmation: &Value) -> RemoveInput {
        let mut context = confirmation.clone();
        context.as_object_mut().unwrap().remove("params");
        context.as_object_mut().unwrap().remove("expiresAt");
        RemoveInput {
            id: "dev-wj-001".into(),
            expected_version: 0,
            context: serde_json::from_value(context).unwrap(),
        }
    }
    #[test]
    fn approval_mode_defaults_to_asking_and_rejects_unknown_values() {
        assert_eq!(ApprovalMode::parse(None), Ok(ApprovalMode::AskUser));
        assert_eq!(ApprovalMode::parse(Some("ask-user")), Ok(ApprovalMode::AskUser));
        assert_eq!(ApprovalMode::parse(Some("full-access")), Ok(ApprovalMode::FullAccess));
        for value in ["", "invalid", "FULL-ACCESS"] {
            assert_eq!(ApprovalMode::parse(Some(value)), Err("INVALID_APPROVAL_MODE"));
        }
    }
    #[test]
    fn full_access_automatically_approves_only_a_bound_request_and_consumes_it_once() {
        let (mut host, response, confirmation) = setup();
        host.approval_mode = ApprovalMode::FullAccess;
        assert!(host.prepare_confirmation(&confirmation, 3).is_err());
        host.response(&response, 3).unwrap();
        let (key, _, _) = host.prepare_confirmation(&confirmation, 4).unwrap();
        assert_eq!(host.records[&key].approval, Approval::Approved);
        assert_eq!(host.remove(&input(&confirmation), 5).unwrap().result, json!({"deletedId":"dev-wj-001"}));
        assert_eq!(host.remove(&input(&confirmation), 6).unwrap().snapshot.version, 1);
        assert_eq!(host.snapshot().devices.len(), 6);
        assert!(host.prepare_confirmation(&confirmation, 7).is_err());
    }
    #[test]
    fn full_access_does_not_relax_parameters_scope_expiry_version_or_reload_checks() {
        for change in 0..6 {
            let (mut host, response, mut confirmation) = setup();
            host.approval_mode = ApprovalMode::FullAccess;
            host.response(&response, 3).unwrap();
            match change {
                0 => confirmation["params"]["id"] = json!("dev-wj-002"),
                1 => confirmation["session"]["subject"] = json!("reader"),
                2 => confirmation["expiresAt"] = json!(4),
                3 => {
                    host.remove_human(&HumanInput { id: "dev-other".into(), expected_version: 0 }, host.generation).unwrap();
                }
                4 => { host.bind("runtime-2".into()).unwrap(); }
                _ => { host.observe(&json!({"type":"sessions","connections":[]}), 4).unwrap(); }
            }
            assert!(host.prepare_confirmation(&confirmation, 4).is_err());
            assert!(host.remove(&input(&confirmation), 5).is_err());
            assert!(host.snapshot().devices.iter().any(|device| device.id == "dev-wj-001"));
        }
    }
    #[test]
    fn requires_authenticated_request_bound_response_and_native_approval() {
        let (mut host, response, confirmation) = setup();
        assert!(host.prepare_confirmation(&confirmation, 3).is_err());
        host.response(&response, 3).unwrap();
        assert!(host.remove(&input(&confirmation), 4).is_err());
        let (key, display, generation) = host.prepare_confirmation(&confirmation, 4).unwrap();
        assert_eq!(display, "WJ-Gateway-01 (dev-wj-001)");
        assert!(!host.finish_confirmation(&key, generation, false, 5));
        assert!(host.remove(&input(&confirmation), 6).is_err());
        assert_eq!(host.snapshot().devices.len(), 7);
    }
    #[test]
    fn consumes_approval_once_and_replays_native_result_without_second_delete() {
        let (mut host, response, confirmation) = setup();
        host.response(&response, 3).unwrap();
        let (key, _, generation) = host.prepare_confirmation(&confirmation, 4).unwrap();
        assert!(host.finish_confirmation(&key, generation, true, 5));
        assert_eq!(
            host.remove(&input(&confirmation), 6).unwrap().result,
            json!({"deletedId":"dev-wj-001"})
        );
        assert_eq!(
            host.remove(&input(&confirmation), 7)
                .unwrap()
                .snapshot
                .version,
            1
        );
        assert_eq!(host.snapshot().devices.len(), 6);
        assert!(host.prepare_confirmation(&confirmation, 8).is_err());
    }
    #[test]
    fn parameter_substitution_fake_session_and_operation_labels_cannot_grant_access() {
        let (mut host, response, confirmation) = setup();
        host.response(&response, 3).unwrap();
        for (field, value) in [
            ("params", json!({"id":"dev-wj-002"})),
            ("operationId", json!("forged")),
            ("expectedRevision", json!(3)),
        ] {
            let mut forged = confirmation.clone();
            forged[field] = value;
            assert!(host.prepare_confirmation(&forged, 4).is_err());
        }
        let mut forged = confirmation.clone();
        forged["session"]["subject"] = json!("reader");
        assert!(host.prepare_confirmation(&forged, 4).is_err());
        assert_eq!(host.snapshot().devices.len(), 7);
    }
    #[test]
    fn expiry_session_revocation_document_reload_and_business_conflict_revoke_approval() {
        for change in 0..4 {
            let (mut host, response, confirmation) = setup();
            host.response(&response, 3).unwrap();
            let (key, _, generation) = host.prepare_confirmation(&confirmation, 4).unwrap();
            match change {
                0 => {}
                1 => host
                    .observe(&json!({"type":"sessions","connections":[]}), 5)
                    .unwrap(),
                2 => {
                    host.bind("runtime-2".into()).unwrap();
                }
                _ => {
                    let human = HumanInput {
                        id: "dev-other".into(),
                        expected_version: 0,
                    };
                    host.remove_human(&human, generation).unwrap();
                }
            }
            assert!(!host.finish_confirmation(
                &key,
                generation,
                true,
                if change == 0 { 50001 } else { 6 }
            ));
            assert!(host.remove(&input(&confirmation), 50002).is_err());
            assert!(host
                .snapshot()
                .devices
                .iter()
                .any(|device| device.id == "dev-wj-001"));
        }
    }
    #[test]
    fn unknown_or_malformed_bridge_methods_and_cross_request_responses_are_rejected() {
        let (mut host, mut response, _) = setup();
        response["response"]["requestId"] = json!("other-request");
        assert!(host.response(&response, 3).is_err());
        let malformed = json!({"type":"request","id":"bridge-2","connectionId":"connection-1","instanceId":"runtime-1","method":"shell","request":{"instanceId":"runtime-1","requestId":"r2"}});
        assert!(host.observe(&malformed, 4).is_err());
        assert_eq!(host.snapshot().version, 0);
    }
    #[test]
    fn a_terminal_core_failure_revokes_an_unconsumed_native_approval() {
        let (mut host, response, confirmation) = setup();
        host.response(&response, 3).unwrap();
        let (key, _, generation) = host.prepare_confirmation(&confirmation, 4).unwrap();
        assert!(host.finish_confirmation(&key, generation, true, 5));
        host.observe(&json!({"type":"request","id":"bridge-2","connectionId":"connection-1","instanceId":"runtime-1","method":"getOperation","request":{"protocolVersion":"0.1","requestId":"request-2","instanceId":"runtime-1","operationId":"op-1"}}), 6).unwrap();
        let mut terminal = response;
        terminal["id"] = json!("bridge-2");
        terminal["response"]["requestId"] = json!("request-2");
        terminal["response"]["data"]["operation"]["status"] = json!("failed");
        host.response(&terminal, 7).unwrap();
        assert!(host.remove(&input(&confirmation), 8).is_err());
        assert_eq!(host.snapshot().devices.len(), 7);
    }
    #[test]
    fn a_missing_core_operation_revokes_an_unconsumed_native_approval() {
        let (mut host, response, confirmation) = setup();
        host.response(&response, 3).unwrap();
        let (key, _, generation) = host.prepare_confirmation(&confirmation, 4).unwrap();
        assert!(host.finish_confirmation(&key, generation, true, 5));
        host.observe(&json!({"type":"request","id":"bridge-2","connectionId":"connection-1","instanceId":"runtime-1","method":"getOperation","request":{"protocolVersion":"0.1","requestId":"request-2","instanceId":"runtime-1","operationId":"op-1"}}), 6).unwrap();
        let missing = json!({"type":"response","id":"bridge-2","connectionId":"connection-1","instanceId":"runtime-1","response":{"protocolVersion":"0.1","requestId":"request-2","instanceId":"runtime-1","revision":2,"ok":false,"error":{"code":"NOT_FOUND","message":"The requested resource does not exist."}}});
        host.response(&missing, 7).unwrap();
        assert!(host.remove(&input(&confirmation), 8).is_err());
        assert_eq!(host.records[&key].approval, Approval::Denied);
        assert_eq!(host.snapshot().devices.len(), 7);
    }
    #[test]
    fn missing_operations_cannot_revoke_other_grants_or_bypass_request_and_session_checks() {
        for change in 0..3 {
            let (mut host, response, confirmation) = setup();
            host.response(&response, 3).unwrap();
            let (key, _, generation) = host.prepare_confirmation(&confirmation, 4).unwrap();
            assert!(host.finish_confirmation(&key, generation, true, 5));
            let operation_id = if change == 0 {
                "other-operation"
            } else {
                "op-1"
            };
            host.observe(&json!({"type":"request","id":"bridge-2","connectionId":"connection-1","instanceId":"runtime-1","method":"getOperation","request":{"protocolVersion":"0.1","requestId":"request-2","instanceId":"runtime-1","operationId":operation_id}}), 6).unwrap();
            let mut missing = json!({"type":"response","id":"bridge-2","connectionId":"connection-1","instanceId":"runtime-1","response":{"protocolVersion":"0.1","requestId":"request-2","instanceId":"runtime-1","revision":2,"ok":false,"error":{"code":"NOT_FOUND","message":"The requested resource does not exist."}}});
            match change {
                0 => {
                    host.response(&missing, 7).unwrap();
                    assert_eq!(host.records[&key].approval, Approval::Approved);
                }
                1 => {
                    missing["response"]["requestId"] = json!("forged-request");
                    assert!(host.response(&missing, 7).is_err());
                    assert_eq!(host.records[&key].approval, Approval::Approved);
                }
                _ => {
                    host.observe(&json!({"type":"sessions","connections":[]}), 7)
                        .unwrap();
                    assert!(host.response(&missing, 8).is_err());
                    assert!(host.remove(&input(&confirmation), 9).is_err());
                }
            }
            assert_eq!(host.snapshot().devices.len(), 7);
        }
    }
    #[test]
    fn missing_core_operations_preserve_a_consumed_native_result() {
        let (mut host, response, confirmation) = setup();
        host.response(&response, 3).unwrap();
        let (key, _, generation) = host.prepare_confirmation(&confirmation, 4).unwrap();
        assert!(host.finish_confirmation(&key, generation, true, 5));
        let result = host.remove(&input(&confirmation), 6).unwrap().result;
        host.observe(&json!({"type":"request","id":"bridge-2","connectionId":"connection-1","instanceId":"runtime-1","method":"getOperation","request":{"protocolVersion":"0.1","requestId":"request-2","instanceId":"runtime-1","operationId":"op-1"}}), 7).unwrap();
        let missing = json!({"type":"response","id":"bridge-2","connectionId":"connection-1","instanceId":"runtime-1","response":{"protocolVersion":"0.1","requestId":"request-2","instanceId":"runtime-1","revision":2,"ok":false,"error":{"code":"NOT_FOUND","message":"The requested resource does not exist."}}});
        host.response(&missing, 8).unwrap();
        assert_eq!(
            host.remove(&input(&confirmation), 9).unwrap().result,
            result
        );
        assert_eq!(host.records[&key].approval, Approval::Consumed);
        assert_eq!(host.snapshot().version, 1);
        assert_eq!(host.snapshot().devices.len(), 6);
    }
    #[test]
    fn renderer_expiry_cannot_extend_the_native_five_minute_cap() {
        let (mut host, response, mut confirmation) = setup();
        host.response(&response, 3).unwrap();
        confirmation["expiresAt"] = json!(900000);
        let (key, _, generation) = host.prepare_confirmation(&confirmation, 4).unwrap();
        assert_eq!(host.records[&key].expires_at, 300002);
        assert!(host.finish_confirmation(&key, generation, true, 300001));
        assert!(host.remove(&input(&confirmation), 300002).is_err());
        assert_eq!(host.snapshot().devices.len(), 7);
    }
}

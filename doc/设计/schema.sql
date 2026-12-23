-- 第 7 课物理设计评审稿。仅在空白测试库执行，已有同名 schema 时停止。
BEGIN;
CREATE SCHEMA askmatch;
SET LOCAL search_path = askmatch;

-- UC-08。关闭后断开用户关联，保留唯一的防重注册摘要。
CREATE TABLE account (
    account_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    login_name varchar(20) UNIQUE CHECK (login_name ~ '^[A-Za-z0-9]{4,20}$'),
    student_id_hash bytea NOT NULL UNIQUE CHECK (octet_length(student_id_hash) = 32),
    password_hash text,
    credential_version bigint NOT NULL DEFAULT 1 CHECK (credential_version > 0),
    failed_login_attempts smallint NOT NULL DEFAULT 0 CHECK (failed_login_attempts BETWEEN 0 AND 5),
    locked_until timestamptz,
    closed_at timestamptz,
    CHECK ((failed_login_attempts = 5) = (locked_until IS NOT NULL)),
    CHECK ((closed_at IS NULL AND login_name IS NOT NULL AND password_hash IS NOT NULL)
        OR (closed_at IS NOT NULL AND login_name IS NULL AND password_hash IS NULL
            AND failed_login_attempts = 0))
);

CREATE TABLE app_user (
    user_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id bigint UNIQUE REFERENCES account,
    is_operator boolean NOT NULL DEFAULT false,
    current_no_show_count integer NOT NULL DEFAULT 0 CHECK (current_no_show_count >= 0),
    fulfillment_progress smallint NOT NULL DEFAULT 0 CHECK (fulfillment_progress IN (0,1)),
    CHECK (current_no_show_count > 0 OR fulfillment_progress = 0),
    CHECK (account_id IS NOT NULL OR (NOT is_operator AND current_no_show_count = 0))
);

CREATE TABLE session (
    session_id bytea PRIMARY KEY CHECK (octet_length(session_id) = 32),
    account_id bigint NOT NULL REFERENCES account,
    expires_at timestamptz NOT NULL,
    invalidated_at timestamptz
);
CREATE INDEX live_sessions ON session (account_id) WHERE invalidated_at IS NULL;
CREATE INDEX session_expiry ON session (expires_at);

CREATE TABLE profile (
    user_id bigint PRIMARY KEY REFERENCES app_user,
    nickname varchar(64) NOT NULL CHECK (btrim(nickname) <> ''),
    nickname_visibility varchar(16) NOT NULL DEFAULT 'PUBLIC',
    relation_visibility varchar(16) NOT NULL DEFAULT 'PRIVATE',
    CHECK (nickname_visibility IN ('PUBLIC','CONFIRMED','PRIVATE')),
    CHECK (relation_visibility IN ('PUBLIC','AUTHORIZED','PRIVATE'))
);

CREATE TABLE profile_field (
    user_id bigint REFERENCES profile ON DELETE CASCADE,
    field_code varchar(40),
    field_value text NOT NULL,
    visibility varchar(16) NOT NULL DEFAULT 'PRIVATE'
        CHECK (visibility IN ('PUBLIC','CONFIRMED','PRIVATE')),
    PRIMARY KEY (user_id, field_code)
);

CREATE TABLE relation_grant (
    owner_user_id bigint REFERENCES profile ON DELETE CASCADE,
    viewer_user_id bigint REFERENCES profile ON DELETE CASCADE,
    PRIMARY KEY (owner_user_id, viewer_user_id),
    CHECK (owner_user_id <> viewer_user_id)
);

CREATE TABLE block (
    blocker_user_id bigint REFERENCES app_user,
    blocked_user_id bigint REFERENCES app_user,
    PRIMARY KEY (blocker_user_id, blocked_user_id),
    CHECK (blocker_user_id <> blocked_user_id)
);

-- M1 用 FIXED。投票候选及选票与失约投票独立。
CREATE TABLE activity (
    activity_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organizer_user_id bigint NOT NULL REFERENCES app_user,
    kind varchar(16) NOT NULL DEFAULT 'ACTIVITY' CHECK (kind IN ('ACTIVITY','TEMPORARY')),
    activity_type varchar(40) NOT NULL,
    time_mode varchar(8) NOT NULL DEFAULT 'FIXED' CHECK (time_mode IN ('FIXED','POLL')),
    poll_deadline timestamptz,
    starts_at timestamptz,
    location varchar(200) NOT NULL CHECK (btrim(location) <> ''),
    capacity integer NOT NULL CHECK (capacity >= 2),
    share_cost boolean NOT NULL,
    status varchar(16) NOT NULL DEFAULT 'SCHEDULED'
        CHECK (status IN ('SCHEDULED','IN_PROGRESS','ENDED','CANCELLED')),
    arrangement_version integer NOT NULL DEFAULT 1 CHECK (arrangement_version > 0),
    confirmation_window_minutes integer NOT NULL DEFAULT 1440
        CHECK (confirmation_window_minutes BETWEEN 30 AND 10080),
    roster_locked_at timestamptz,
    unlisting_reason varchar(40),
    CHECK ((time_mode = 'FIXED' AND starts_at IS NOT NULL AND poll_deadline IS NULL)
        OR (time_mode = 'POLL' AND poll_deadline IS NOT NULL)),
    CHECK (starts_at IS NOT NULL OR (roster_locked_at IS NULL AND status IN ('SCHEDULED','CANCELLED')))
);
CREATE INDEX activity_listing ON activity (activity_type, starts_at, activity_id)
    WHERE status = 'SCHEDULED' AND unlisting_reason IS NULL;
CREATE INDEX activity_clock ON activity (starts_at) WHERE status = 'SCHEDULED';
CREATE INDEX my_activities ON activity (organizer_user_id, starts_at DESC);

CREATE TABLE time_option (
    activity_id bigint REFERENCES activity,
    option_no integer CHECK (option_no > 0),
    candidate_at timestamptz NOT NULL,
    PRIMARY KEY (activity_id, option_no),
    UNIQUE (activity_id, candidate_at)
);

CREATE TABLE time_vote (
    activity_id bigint,
    voter_user_id bigint REFERENCES app_user,
    option_no integer NOT NULL,
    cast_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (activity_id, voter_user_id),
    FOREIGN KEY (activity_id, option_no) REFERENCES time_option
);

CREATE TABLE application (
    application_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    activity_id bigint NOT NULL REFERENCES activity,
    user_id bigint NOT NULL REFERENCES app_user,
    status varchar(32) NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN (
        'SUBMITTED','ACCEPTED','CONFIRMED','REJECTED','WAITLISTED','WAITLIST_OFFERED','WAITLIST_ENDED',
        'PENDING_RECONFIRMATION','WITHDRAWN','EXPIRED','ACTIVITY_CANCELLED')),
    status_reason varchar(32) CHECK (status_reason IN (
        'ROSTER_LOCKED','CONFIRMATION_EXPIRED','RECONFIRMATION_EXPIRED')),
    submitted_at timestamptz NOT NULL DEFAULT now(),
    confirmation_deadline timestamptz,
    waitlisted_at timestamptz,
    was_confirmed_at_lock boolean NOT NULL DEFAULT false,
    withdrawal_reason text,
    UNIQUE (activity_id, user_id),
    CHECK ((status = 'EXPIRED') = (status_reason IS NOT NULL)),
    CHECK (status NOT IN ('ACCEPTED','PENDING_RECONFIRMATION') OR confirmation_deadline IS NOT NULL),
    CHECK (status NOT IN ('WAITLISTED','WAITLIST_OFFERED') OR waitlisted_at IS NOT NULL)
);
CREATE INDEX roster_queue ON application (activity_id, status, waitlisted_at, application_id);
CREATE INDEX my_applications ON application (user_id, submitted_at DESC);
CREATE INDEX application_due ON application (confirmation_deadline)
    WHERE status IN ('ACCEPTED','PENDING_RECONFIRMATION');

CREATE TABLE waitlist_offer (
    offer_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    application_id bigint NOT NULL REFERENCES application,
    arrangement_version integer NOT NULL CHECK (arrangement_version > 0),
    deadline timestamptz NOT NULL,
    status varchar(16) NOT NULL DEFAULT 'OPEN'
        CHECK (status IN ('OPEN','ACCEPTED','DECLINED','EXPIRED','CANCELLED'))
);
CREATE UNIQUE INDEX one_active_offer ON waitlist_offer (application_id) WHERE status = 'OPEN';
CREATE INDEX offer_expiry ON waitlist_offer (deadline) WHERE status = 'OPEN';

CREATE TABLE activity_change (
    change_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    activity_id bigint NOT NULL REFERENCES activity,
    version integer NOT NULL CHECK (version >= 2),
    kind varchar(24) NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    previous_start timestamptz,
    new_start timestamptz NOT NULL,
    previous_location varchar(200) NOT NULL,
    new_location varchar(200) NOT NULL,
    UNIQUE (activity_id, version)
);

-- 普通邀请的发起者由活动确定。
CREATE TABLE invitation (
    invitation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    activity_id bigint NOT NULL REFERENCES activity,
    recipient_user_id bigint NOT NULL REFERENCES app_user,
    status varchar(16) NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENT','DECLINED'))
);

CREATE TABLE activity_settlement (
    activity_id bigint PRIMARY KEY REFERENCES activity,
    opened_at timestamptz NOT NULL,
    settled_at timestamptz CHECK (settled_at >= opened_at)
);

CREATE TABLE settlement_member (
    activity_id bigint REFERENCES activity_settlement,
    user_id bigint REFERENCES app_user,
    outcome varchar(16) CHECK (outcome IN ('FULFILLED','NO_SHOW')),
    PRIMARY KEY (activity_id, user_id)
);
CREATE INDEX member_history ON settlement_member (user_id, activity_id);

CREATE TABLE no_show_vote (
    activity_id bigint,
    target_user_id bigint,
    initiator_user_id bigint NOT NULL,
    opened_at timestamptz NOT NULL DEFAULT now(),
    status varchar(16) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PASSED','FAILED')),
    PRIMARY KEY (activity_id, target_user_id),
    FOREIGN KEY (activity_id, target_user_id) REFERENCES settlement_member,
    FOREIGN KEY (activity_id, initiator_user_id) REFERENCES settlement_member,
    CHECK (initiator_user_id <> target_user_id)
);

CREATE TABLE ballot (
    activity_id bigint,
    target_user_id bigint,
    voter_user_id bigint,
    choice boolean NOT NULL,
    cast_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (activity_id, target_user_id, voter_user_id),
    FOREIGN KEY (activity_id, target_user_id) REFERENCES no_show_vote,
    FOREIGN KEY (activity_id, voter_user_id) REFERENCES settlement_member,
    CHECK (voter_user_id <> target_user_id)
);

CREATE TABLE report (
    report_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reporter_user_id bigint NOT NULL REFERENCES app_user,
    target_user_id bigint REFERENCES app_user,
    activity_id bigint REFERENCES activity,
    category varchar(40) NOT NULL,
    description text,
    status varchar(24) NOT NULL,
    disposition varchar(40),
    appeal_reason text,
    appeal_status varchar(24),
    CHECK (target_user_id IS NOT NULL OR activity_id IS NOT NULL)
);
CREATE INDEX report_queue ON report (status, report_id);

CREATE TABLE audit_entry (
    audit_entry_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_user_id bigint NOT NULL REFERENCES app_user,
    operation varchar(64) NOT NULL,
    target_reference varchar(128) NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    result varchar(24) NOT NULL
);
CREATE INDEX audit_history ON audit_entry (actor_user_id, occurred_at DESC);

-- 业务事件只记一次，收件状态按人保存。仅一个非空的直接关联。
CREATE TABLE notification_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event varchar(48) NOT NULL,
    business_key varchar(128) NOT NULL,
    activity_id bigint REFERENCES activity,
    application_id bigint REFERENCES application,
    offer_id bigint REFERENCES waitlist_offer,
    change_id bigint REFERENCES activity_change,
    invitation_id bigint REFERENCES invitation,
    report_id bigint REFERENCES report,
    UNIQUE (event, business_key),
    CHECK (num_nonnulls(activity_id, application_id, offer_id, change_id, invitation_id, report_id) = 1)
);

CREATE TABLE notification (
    notification_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id bigint NOT NULL REFERENCES notification_event,
    recipient_user_id bigint NOT NULL REFERENCES app_user,
    created_at timestamptz NOT NULL DEFAULT now(),
    inbox_status varchar(16) NOT NULL DEFAULT 'UNREAD' CHECK (inbox_status IN ('UNREAD','READ')),
    push_status varchar(16) NOT NULL DEFAULT 'SKIPPED'
        CHECK (push_status IN ('SKIPPED','PENDING','SENDING','RETRY','ACCEPTED','FAILED')),
    attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
    next_attempt_at timestamptz,
    lease_until timestamptz,
    UNIQUE (event_id, recipient_user_id),
    CHECK ((push_status = 'SENDING') = (lease_until IS NOT NULL)),
    CHECK ((push_status IN ('PENDING','RETRY')) = (next_attempt_at IS NOT NULL)),
    CHECK (push_status NOT IN ('PENDING','RETRY') OR attempts < 4)
);
CREATE INDEX inbox_page ON notification (recipient_user_id, created_at DESC, notification_id DESC);
CREATE INDEX push_due ON notification (next_attempt_at) WHERE push_status IN ('PENDING','RETRY');
CREATE INDEX push_reclaim ON notification (lease_until) WHERE push_status = 'SENDING';

CREATE TABLE push_attempt (
    notification_id bigint REFERENCES notification ON DELETE CASCADE,
    attempt_no smallint CHECK (attempt_no BETWEEN 1 AND 4),
    attempted_at timestamptz NOT NULL DEFAULT now(),
    result varchar(24),
    PRIMARY KEY (notification_id, attempt_no)
);
COMMIT;

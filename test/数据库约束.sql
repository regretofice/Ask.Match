-- 仅限已执行 doc/设计/schema.sql 的隔离测试库。异常类型不符或未拒绝坏数据时中止。
-- 行级写入随事务回滚，PostgreSQL 自增序列仍会前进。
BEGIN;
SET LOCAL search_path = askmatch;
DO $checks$
DECLARE
    acc bigint;
    owner_id bigint;
    a bigint;
    b bigint;
    act bigint;
    signup bigint;
    evt bigint;
    msg bigint;
BEGIN
    INSERT INTO account (login_name, student_id_hash, password_hash)
        VALUES ('demo01', decode(repeat('01',32),'hex'), 'fixture') RETURNING account_id INTO acc;
    INSERT INTO app_user (account_id) VALUES (acc) RETURNING user_id INTO owner_id;
    INSERT INTO profile (user_id, nickname) VALUES (owner_id, '发起者');
    INSERT INTO profile_field VALUES (owner_id, 'contact', 'fixture', 'PRIVATE');

    BEGIN
        INSERT INTO account (login_name, student_id_hash, password_hash)
            VALUES ('demo01', decode(repeat('02',32),'hex'), 'fixture');
        RAISE EXCEPTION 'D01 登录名重复';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
        UPDATE account SET failed_login_attempts = 5 WHERE account_id = acc;
        RAISE EXCEPTION 'D02 失败五次但未锁定';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    WITH created AS (
        INSERT INTO account (login_name, student_id_hash, password_hash)
        VALUES ('demo02', decode(repeat('02',32),'hex'), 'fixture') RETURNING account_id
    ) INSERT INTO app_user (account_id) SELECT account_id FROM created RETURNING user_id INTO a;
    WITH created AS (
        INSERT INTO account (login_name, student_id_hash, password_hash)
        VALUES ('demo03', decode(repeat('03',32),'hex'), 'fixture') RETURNING account_id
    ) INSERT INTO app_user (account_id) SELECT account_id FROM created RETURNING user_id INTO b;

    INSERT INTO activity (organizer_user_id, activity_type, starts_at, location, capacity, share_cost)
        VALUES (owner_id, 'SPORTS', now() + interval '2 days', '操场', 2, false)
        RETURNING activity_id INTO act;
    BEGIN
        UPDATE activity SET capacity = 1 WHERE activity_id = act;
        RAISE EXCEPTION 'D03 人数上限小于二';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    INSERT INTO application (activity_id, user_id) VALUES (act, a) RETURNING application_id INTO signup;
    BEGIN
        INSERT INTO application (activity_id, user_id) VALUES (act, a);
        RAISE EXCEPTION 'D04 同人同场重复报名';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
        UPDATE application SET status = 'ACCEPTED' WHERE application_id = signup;
        RAISE EXCEPTION 'D05 接受时缺少确认截止时间';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    UPDATE application SET status = 'WAITLIST_OFFERED', waitlisted_at = now() WHERE application_id = signup;
    INSERT INTO waitlist_offer (application_id, arrangement_version, deadline)
        VALUES (signup, 1, now() + interval '30 min');
    BEGIN
        INSERT INTO waitlist_offer (application_id, arrangement_version, deadline)
            VALUES (signup, 1, now() + interval '20 min');
        RAISE EXCEPTION 'D06 同一报名有两份未决邀请';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    UPDATE waitlist_offer SET status = 'ACCEPTED' WHERE application_id = signup;
    UPDATE application SET status = 'CONFIRMED' WHERE application_id = signup;

    BEGIN
        INSERT INTO notification_event (event, business_key, activity_id, application_id)
            VALUES ('SUBMITTED', signup::text, act, signup);
        RAISE EXCEPTION 'D07 通知关联多个直接对象';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    INSERT INTO notification_event (event, business_key, application_id)
        VALUES ('SUBMITTED', signup::text, signup) RETURNING event_id INTO evt;
    INSERT INTO notification (event_id, recipient_user_id) VALUES (evt, owner_id)
        RETURNING notification_id INTO msg;
    BEGIN
        INSERT INTO notification (event_id, recipient_user_id) VALUES (evt, owner_id);
        RAISE EXCEPTION 'D08 同一事件重复通知';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO push_attempt (notification_id, attempt_no) VALUES (msg, 5);
        RAISE EXCEPTION 'D09 推送超过首次加三次重试';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    INSERT INTO activity_settlement (activity_id, opened_at) VALUES (act, now());
    INSERT INTO settlement_member (activity_id, user_id) VALUES (act, owner_id), (act, a);
    INSERT INTO no_show_vote (activity_id, target_user_id, initiator_user_id) VALUES (act, a, owner_id);
    BEGIN
        INSERT INTO ballot (activity_id, target_user_id, voter_user_id, choice) VALUES (act, a, b, true);
        RAISE EXCEPTION 'D10 名单外表态';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO ballot (activity_id, target_user_id, voter_user_id, choice) VALUES (act, a, a, true);
        RAISE EXCEPTION 'D11 本人为自己表态';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    INSERT INTO ballot (activity_id, target_user_id, voter_user_id, choice) VALUES (act, a, owner_id, true);
    BEGIN
        INSERT INTO ballot (activity_id, target_user_id, voter_user_id, choice) VALUES (act, a, owner_id, false);
        RAISE EXCEPTION 'D12 重复表态';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;

    -- #72 锁定失效与候补结束在接口上使用不同的状态。
    INSERT INTO application (activity_id, user_id, status, status_reason)
        VALUES (act, b, 'EXPIRED', 'ROSTER_LOCKED');
    BEGIN
        UPDATE application SET status = 'WAITLIST_ENDED' WHERE activity_id = act AND user_id = b;
        RAISE EXCEPTION 'D15 退出候补不应带有失效原因';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    UPDATE application SET status = 'WAITLIST_ENDED', status_reason = NULL, waitlisted_at = now()
        WHERE activity_id = act AND user_id = b;

    -- 只核对注销后的表关系，不代替真实注销流程。
    DELETE FROM notification WHERE recipient_user_id = owner_id;
    DELETE FROM profile WHERE user_id = owner_id;
    UPDATE app_user SET account_id = NULL WHERE user_id = owner_id;
    UPDATE account SET login_name = NULL, password_hash = NULL, closed_at = now(),
        credential_version = credential_version + 1 WHERE account_id = acc;
    IF EXISTS (SELECT FROM profile_field WHERE user_id = owner_id)
        OR NOT EXISTS (SELECT FROM settlement_member WHERE activity_id = act AND user_id = owner_id)
    THEN RAISE EXCEPTION 'D13 资料残留或结算历史丢失';
    END IF;
    BEGIN
        INSERT INTO account (login_name, student_id_hash, password_hash)
            VALUES ('demo04', decode(repeat('01',32),'hex'), 'fixture');
        RAISE EXCEPTION 'D14 注销后学号可重复注册';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
END;
$checks$;
SELECT 'D01-D15 OK' AS result;
ROLLBACK;

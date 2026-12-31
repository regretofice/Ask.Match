'use strict';

/**
 * 读取路径的余量表达式。
 * 调用前应先执行 runDueWork()，保证已到锁定点的活动已落库 roster_locked_at。
 * 锁定前：容量减去 ACCEPTED / CONFIRMED / PENDING_RECONFIRMATION。
 * 锁定后：容量减去 was_confirmed_at_lock，固化名单。
 */
function remainingSlotsExpression(alias = 'a') {
  return `(CASE
    WHEN ${alias}.roster_locked_at IS NOT NULL
      THEN (${alias}.capacity - (SELECT count(*)::int FROM application rem
            WHERE rem.activity_id = ${alias}.activity_id AND rem.was_confirmed_at_lock))
    ELSE (${alias}.capacity - (SELECT count(*)::int FROM application rem
          WHERE rem.activity_id = ${alias}.activity_id
            AND rem.status IN ('ACCEPTED','CONFIRMED','PENDING_RECONFIRMATION')))
  END)::int`;
}

/**
 * 未注销用户显示昵称；已注销账号按设计统一显示“已注销用户”。
 */
function visibleNicknameExpression(userAlias = 'u', profileAlias = 'p') {
  return `(CASE
    WHEN ${profileAlias}.nickname IS NOT NULL THEN ${profileAlias}.nickname
    WHEN ${userAlias}.account_id IS NULL AND NOT ${userAlias}.is_operator THEN '已注销用户'
    ELSE '用户' || ${userAlias}.user_id
  END)`;
}

module.exports = { remainingSlotsExpression, visibleNicknameExpression };


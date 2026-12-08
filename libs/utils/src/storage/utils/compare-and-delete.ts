/** Redis Lua script for `deleteIfEquals`: deletes KEYS[1] only while it holds ARGV[1], returning 1 or 0. */
export const COMPARE_AND_DELETE_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/** Redis Lua script for `expireIfEquals`: sets KEYS[1]'s TTL to ARGV[2] seconds only while it holds ARGV[1]. */
export const COMPARE_AND_EXPIRE_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) end return 0`;

/**
 * Redis Lua script for `extendTtl`: gives KEYS[1] ARGV[1] seconds to live when it has no TTL or a shorter one, never
 * shortening it, returning 1 when it set the TTL and 0 otherwise (a missing key included).
 */
export const EXTEND_TTL_SCRIPT = `local left = redis.call('PTTL', KEYS[1]) if left == -2 then return 0 end if left == -1 or left < tonumber(ARGV[1]) * 1000 then return redis.call('EXPIRE', KEYS[1], ARGV[1]) end return 0`;

/** Redis Lua script for `setIfEquals`: sets KEYS[1] to ARGV[2], with ARGV[3] seconds to live if given, only while it holds ARGV[1]. */
export const COMPARE_AND_SET_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then if ARGV[3] then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) else redis.call('SET', KEYS[1], ARGV[2]) end return 1 end return 0`;

/**
 * Redis Lua script for `addToSet`: adds ARGV[2..] to the set KEYS[1]; with ARGV[1] > 0 raises its TTL to ARGV[1] seconds
 * (never lowering it, nor giving a set with no expiry one), and with ARGV[1] = 0 removes its expiry.
 */
export const ADD_TO_SET_SCRIPT = `local left = redis.call('PTTL', KEYS[1]) redis.call('SADD', KEYS[1], unpack(ARGV, 2)) local ttl = tonumber(ARGV[1]) if ttl == 0 then redis.call('PERSIST', KEYS[1]) elseif left == -2 or (left >= 0 and left < ttl * 1000) then redis.call('EXPIRE', KEYS[1], ttl) end return 1`;

/** Redis Lua script for `removeFromSet`: removes ARGV from the set KEYS[1]; Redis deletes a set left empty. */
export const REMOVE_FROM_SET_SCRIPT = `return redis.call('SREM', KEYS[1], unpack(ARGV))`;

/** Redis Lua script for `setMembers`: the members of the set KEYS[1]. */
export const SET_MEMBERS_SCRIPT = `return redis.call('SMEMBERS', KEYS[1])`;

/** KEYS[1] a lock, ARGV[1] the token that took it: deletes the lock only while that token holds it. */
export const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

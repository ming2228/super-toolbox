
local key, index = KEYS[1], tonumber(ARGV[1])
local item = redis.call("LRANGE", key, index, index)[1]
if not item or (ARGV[2] and ARGV[2] ~= item) then return 0 end
-- A directional LREM suffices unless this value occurs on both sides.
-- Prefer LPOS, then use the same LRANGE permission as the list viewer
-- when LPOS is unavailable. Bound each Lua allocation.
local function contains(value, start, stop)
    if stop and stop < start then return false end
    local pos = redis.pcall("LPOS", key, value, "RANK", stop and 1 or -1)
    if type(pos) ~= "table" then return pos and pos >= start and (not stop or pos <= stop) end
    while not stop or start <= stop do
        local last = stop and math.min(start + 255, stop) or start + 255
        local rows = redis.call("LRANGE", key, start, last)
        for _, v in ipairs(rows) do
            if v == value then return true end
        end
        if #rows < 256 then break end
        start = last + 1
    end
    return false
end
if not contains(item, 0, index - 1) then return redis.call("LREM", key, 1, item) end
if not contains(item, index + 1) then return redis.call("LREM", key, -1, item) end
local marker = "\0super-toolbox:" .. redis.sha1hex(key .. ARGV[1])
if contains(marker, 0, index - 1) then return 0 end
redis.call("LSET", key, index, marker)
local result = redis.pcall("LREM", key, 1, marker)
if result ~= 1 then redis.call("LSET", key, index, item) end
return result

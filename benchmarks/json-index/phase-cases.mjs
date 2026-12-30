// The same sources are passed to the Rust parser and to the project interpreters.
const js=[
 'item.price > 100',
 'item.valid && (item.id % 7 === 0 || item.price * 2 >= 250)',
 'typeof item.name === "string" && item.name.length === 4 && item.tags.length === 2 && item.name.includes("商品")',
 'index < length && item.info.shop === 123 && item.id % 5 !== 0',
 '(item.id % 97) * 2 + item.info.shop',
 'item.name'
]
const py=[
 'item["price"] > 100',
 'item["valid"] and (item["id"] % 7 == 0 or item["price"] * 2 >= 250)',
 'isinstance(item["name"], str) and len(item["name"]) == 3 and len(item["tags"]) == 2 and "商品" in item["name"]',
 'index < length and item["info"]["shop"] == 123 and item["id"] % 5 != 0',
 '(item["id"] % 97) * 2 + item["info"]["shop"]',
 'item["name"]'
]
const ruby=py.map(s=>s.replaceAll(' and ',' && ').replaceAll(' or ',' || '))
ruby[2]='item["name"].is_a?(String) && item["name"].length == 3 && item["tags"].length == 2 && item["name"].include?("商品")'
const lua=[
 'item.price > 100',
 'item.valid and (item.id % 7 == 0 or item.price * 2 >= 250)',
 'type(item.name) == "string" and #item.name == 10 and #item.tags == 2 and string.find(item.name, "商品", 1, true) ~= nil',
 'index < length and item.info.shop == 123 and item.id % 5 ~= 0',
 js[4],js[5]
]
const php=[
 '$item->price > 100',
 '$item->valid && ($item->id % 7 === 0 || $item->price * 2 >= 250)',
 'is_string($item->name) && strlen($item->name) === 10 && count($item->tags) === 2 && str_contains($item->name, "商品")',
 '$index < $length && $item->info->shop === 123 && $item->id % 5 !== 0',
 '($item->id % 97) * 2 + $item->info->shop',
 '$item->name'
]
export const cases=Object.fromEntries(Object.entries({javascript:js,typescript:js,lua,python:py,ruby,php}).map(([lang,list])=>[lang,list.map(s=>'return '+s+(['javascript','typescript','php'].includes(lang)?';':''))]))

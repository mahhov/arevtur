-- windows
local _, _, scriptPath = string.find(arg[0], '(.+[/\\]).-')
package.path = package.path .. ';' .. scriptPath .. '?.lua' -- HeadlessWrapper
package.path = package.path .. ';' .. './lua/?.lua' -- xml

-- linux
package.path = package.path .. ';../runtime/lua/?.lua' -- dkjson & xml

local function debugRespond(response)
    io.write(response .. '\n')
    io.flush()
end

debugRespond('script started')

require('HeadlessWrapper')
debugRespond('HeadlessWrapper loaded')

local dkjson = require 'dkjson'
debugRespond('dkjson loaded')

-- infra

-- PoB changed how classes are constructed (PoB1 #9861, PoB2 #2414):
--   old: new('Item', raw)
--   new: new('Item'):Item(raw); passing extra args to new() is now an error
-- The old new() is variadic, the new one isn't, so that tells them apart.
local newTakesConstructorArgs = debug.getinfo(new, 'u').isvararg
local function construct(className, ...)
    if newTakesConstructorArgs then
        return new(className, ...)
    end
    local object = new(className)
    return object[className](object, ...)
end

local function readFile(path)
    local fileHandle = io.open(path, 'r')
    if not fileHandle then
        return nil
    end
    local fileText = fileHandle:read('*a')
    fileHandle:close()
    return fileText
end

FakeTooltip = {
    text = ''
}
function FakeTooltip:new()
    o = {}
    setmetatable(o, self)
    self.__index = self
    return o
end
function FakeTooltip:AddLine(_, text)
    if text then
        self.text = self.text .. text .. '\n'
    end
end
function FakeTooltip:AddSeparator()
    self.text = self.text .. '\n'
end

function emplaceNewLines(string)
    return string:gsub([[\n]], '\n') -- replace escaped \\n with real \n
end

-- copy 1 level deep
local function shallow(o)
   for k, v in pairs(o) do
       if type(v) == 'table' or type(v) == 'function' then
           o[k] = nil
       end
   end
   return o
end

-- for debugging objects that can't be json encoded
local function dump(o, n)
   if n <= 0 then
     return '"deep"'
   end
   if type(o) == 'table' then
      local s = '{ '
      for k,v in pairs(o) do
         if type(k) == 'table' then k = 'table' end
         if type(k) ~= 'number' then k = '"'..k..'"' end
         s = s .. k .. ' : ' .. dump(v, n - 1) .. ','
      end
      return s .. '} '
   elseif type(o) == 'string' then
       return '"' .. tostring(o:gsub('\n', [[\n]])) .. '"'
   else
      return tostring(o)
   end
end

local sampleItemAmulet = [[
    Item Class: Amulets
    Rarity: Rare
    Empyrean Collar
    Citrine Amulet
    Amber Amulet
]]

-- todo[medium] support ignore eva or arm in eff health
local function loadExtraMods(mods)
    local itemText = sampleItemAmulet .. '\n' .. emplaceNewLines(mods)
    local item = construct('Item', itemText)
    item.type = 'extraSlot'

    local extraSlot = build.itemsTab.slots['extraSlot']
    local oldItem = build.itemsTab.items[extraSlot.selItemId]

    if oldItem and item.raw == oldItem.raw then
        return
    end

    debugRespond('loading extra mods: ' .. itemText)
    build.itemsTab:AddItem(item)
    extraSlot:SetSelItemId(item.id)
    build.buildFlag = true
    build:OnFrame({})
end

-- The trade site and PoB1 say 'One Handed Sword', PoB2 says 'One Hand Sword'
local pobItemTypes
local function toPobItemType(type)
    if not pobItemTypes then
        pobItemTypes = {}
        for _, itemBase in pairs(data.itemBases) do
            pobItemTypes[itemBase.type] = true
        end
    end
    local handType = type:gsub('Handed', 'Hand')
    if not pobItemTypes[type] and pobItemTypes[handType] then
        return handType
    end
    return type
end

local function typeToSlotName(type)
    -- PoE 1 swords, maces, and axes (but not maces) have these extra words that aren't in PoB types
    type = type:gsub("^Any ", "")
    type = type:gsub("^Base ", "")
    type = toPobItemType(type)
    debugRespond(type)

    -- if already have an item of the same type equipped, use its slot; but not a slot of the
    -- inactive weapon set, PoB doesn't count those towards the build's stats
    local activeItemSet = build.itemsTab.activeItemSet
    local activeWeaponSet = activeItemSet.weaponSet or (activeItemSet.useSecondWeaponSet and 2 or 1)
    for _, slot in ipairs(build.itemsTab.orderedSlots) do
        local item = build.itemsTab.items[slot.selItemId]
        if item and item.type == type and (not slot.weaponSet or slot.weaponSet == activeWeaponSet) then
            return slot.slotName
        end
    end

    local fakeItemBase
    for _, itemBase in pairs(data.itemBases) do
        if itemBase.type == type then
            fakeItemBase = itemBase
            break
        end
    end
    if not fakeItemBase then
        return nil
    end

    -- ItemsTab, with charms and flasks removed
    local baseSlots = { 'Weapon 1', 'Weapon 2', 'Helmet', 'Body Armour', 'Gloves', 'Boots', 'Amulet', 'Ring 1', 'Ring 2', 'Belt'}

    -- otherwise, find the first slot that might equip this item
    local fakeItem = { type = type, base = fakeItemBase }
    for _, slotName in ipairs(baseSlots) do
        if build.itemsTab:IsItemValidForSlot(fakeItem, slotName) then
            return slotName
        end
    end
end

local function evalEquippingItem(itemText, copyRunesAndAnoint)
    local item = construct('Item', emplaceNewLines(itemText))
    if not item.base then
        return nil, 'Item missing base type'
    end
    item:NormaliseQuality()
    item:BuildAndParseRaw()

    -- based off of ItemsTabClass:AddItemTooltip
    local comparisons = {}
    local calcFunc, calcBase = build.calcsTab:GetMiscCalculator()
    for slotName, slot in pairs(build.itemsTab.slots) do
        if build.itemsTab:IsItemValidForSlot(item, slotName) and not slot.inactive and (not slot.weaponSet or slot.weaponSet == (build.itemsTab.activeItemSet.useSecondWeaponSet and 2 or 1)) and slot.shown() then
            if copyRunesAndAnoint then
                local equippedItem = build.itemsTab.items[slot.selItemId] or nil
                if equippedItem then
                    -- -1 for corruption, -1 for exceptional
                    local maxRunes = item.base.socketLimit and item.base.socketLimit - 2 or 0
                    if not item.corrupted and item.itemSocketCount < maxRunes then
                        item.itemSocketCount = maxRunes
                    end
                    item.runes = equippedItem.runes
                    for i = equippedItem.itemSocketCount, item.itemSocketCount do
                        equippedItem.runes[i] = equippedItem.runes[1]
                    end

                    if not item.corrupted then
                        for _, mod in ipairs(equippedItem.enchantModLines) do
                            if (#mod.modList > 0 and mod.modList[1].name == 'GrantedPassive') then
                                table.insert(item.enchantModLines, mod)
                            end
                        end
                    end

                    item:UpdateRunes()
                    item:BuildAndParseRaw()
                end
            end

            local comparison = {}
            comparison.slotName = slotName
            local replacedItem = build.itemsTab.items[slot.selItemId]
            comparison.replacedItemName = replacedItem and replacedItem.name or ''

            local output = calcFunc({ repSlotName = slotName, repItem = item})
            comparison.stats = shallow(output)

            local tooltip = FakeTooltip:new()
            build:AddStatComparesToTooltip(tooltip, calcBase, output, '')
            comparison.tooltip = tooltip.text

            table.insert(comparisons, comparison)
        end
    end
    return { name = item.name, text = item:BuildRaw(), baseStats = shallow(calcBase), comparisons = comparisons }, nil
end

-- override the legion timeless jewel reads because Inflate is hard to replicate
data.readLUT = function()
    return {}
end

-- core

debugRespond('ready')

local pendingCommand = ''
local function returnRespond(response)
    pendingCommand = ''
    response = '<.' .. response .. '.>'
    debugRespond(response)
end

while true do
    local input = io.read()
    if pendingCommand ~= '' then
        returnRespond(dkjson.encode({ error = 'No PoB response', details = pendingCommand }))
    end
    local args = dkjson.decode(input)
    pendingCommand = args.cmd
    debugRespond('received command ' .. args.cmd)

    if args.cmd == 'exit' then
        os.exit()

    elseif args.cmd == 'build' then
        loadBuildFromXML(readFile(args.path))
        build.itemsTab:UpdateSockets()
        -- copied from `ItemsTab addSlot`
        local slot = construct('ItemSlotControl', nil, 0, 0, build.itemsTab, 'extraSlot')
        build.itemsTab.slots[slot.slotName] = slot
        table.insert(build.itemsTab.orderedSlots, slot)
        build.itemsTab.slotOrder[slot.slotName] = #build.itemsTab.orderedSlots
        table.insert(build.itemsTab.controls, slot)
        build.itemsTab.activeItemSet.extraSlot = { selItemId = 0 }
        returnRespond('build loaded')

    elseif args.cmd == 'version' then
        returnRespond(APP_NAME)

    elseif args.cmd == 'queryBuildStats' then
        loadExtraMods(args.extraMods)
        returnRespond(dkjson.encode(shallow(build.calcsTab.mainOutput)))

    elseif args.cmd == 'item' then
        -- given item text, see what swapping it in, replacing the currently equipped item of that
        -- type would do for the build
        loadExtraMods(args.extraMods)
        local eval, err = evalEquippingItem(args.text, args.copyRunesAndAnoint)
        if eval then
            returnRespond(dkjson.encode(eval))
        else
            returnRespond(dkjson.encode({ error = err, details = args.text }))
        end

    elseif args.cmd == 'mod' then
        -- given a mod and item type, see what adding that mod to the currently equipped item of
        -- that type would do for the build
        loadExtraMods(args.extraMods)
        local slot = build.itemsTab.slots[typeToSlotName(args.type)]
        if slot then
            local equippedItem = build.itemsTab.items[slot.selItemId] or { raw = sampleItemAmulet }
            local itemText = equippedItem.raw .. '\n' .. args.mod
            local eval, err = evalEquippingItem(itemText, false)
            if eval then
                returnRespond(dkjson.encode(eval))
            else
                returnRespond(dkjson.encode({ error = err, details = itemText }))
            end
        else
            returnRespond(dkjson.encode({ error = 'Could not find slot for type', details = args.type }))
        end

    elseif args.cmd == 'getModWeights' then
        -- given an item type and other params, generate a search query for replacing the currently
        -- equipped item of that type
        loadExtraMods(args.extraMods)
        local itemsTab = build.itemsTab
        local tradeQuery = itemsTab.tradeQuery
        tradeQuery:PriceItem()
        local tradeQueryGenerator = tradeQuery.tradeQueryGenerator

        tradeQuery.statSortSelectionList = {}
        for k, v in pairs(args.weights) do
            if v.percentWeight ~= 0 then
                table.insert(tradeQuery.statSortSelectionList, { stat = v.name, weightMult = v.percentWeight })
            end
        end

        local jewelTypes = {
            ['Any Jewel'] = 'Any',
            ['Base Jewel'] = 'Base',
            ['Abyss Jewel'] = 'Abyss',
        }

        -- TradeQueryClass:PriceItemRowDisplay
        local jewelNodeId
        if jewelTypes[args.type] then
            for nodeId, slot in pairs(itemsTab.sockets) do
                if not slot.inactive then
                    jewelNodeId = nodeId
                    break
                end
            end
        end
        local slot = itemsTab.slots[typeToSlotName(args.type)] or itemsTab.sockets[jewelNodeId]
        if slot then
            tradeQueryGenerator:RequestQuery(slot, { slotTbl = {} },
                    tradeQuery.statSortSelectionList, function(context, query, errMsg)
                        debugRespond('RequestQuery: ' .. (errMsg == nil and 'no error' or errMsg))
                        if type(query) == 'string' then
                            query = dkjson.decode(query)
                        end
                        query = query.query or query
                        local minValue = query.stats[1].value.min
                        returnRespond(dkjson.encode({ minValue, tradeQueryGenerator.modWeights }))
                    end)

            -- TradeQueryGeneratorClass:RequestQuery execute
            local eldritchModSlots = {
                ['Body Armour'] = true,
                ['Helmet'] = true,
                ['Gloves'] = true,
                ['Boots'] = true
            }
            local options = {
                includeCorrupted = args.includeCorrupted,
                includeEldritch = eldritchModSlots[slot.slotName] == true and args.options.includeEldritch,
                includeTalisman = slot.slotName == 'Amulet' and args.options.includeTalisman,
                influence1 = 1,
                influence2 = 1,
                maxPrice = 1,
                statWeights = tradeQuery.statSortSelectionList,
                jewelType = jewelTypes[args.type],
            }
            debugRespond('Slot ' .. slot.slotName .. ', Options ' .. dkjson.encode(options))
            tradeQueryGenerator:StartQuery(slot, options)

            if args.options.includeInfluence then
                for _, influence in pairs(itemLib.influenceInfo) do
                    tradeQueryGenerator.calcContext.testItem[influence.key] = true
                end
            end

            tradeQueryGenerator:OnFrame()
            -- todo[low] replace weakest or empty jewel slot instead of 1st jewel slot
            -- todo[low] make sure these all work for characters with empty slots

            -- StartQuery bails without calling back for item types PoB can't generate weights
            -- for; don't leave the caller waiting
            if pendingCommand ~= '' then
                returnRespond(dkjson.encode({ error = 'PoB can not generate mod weights for type', details = args.type }))
            end

        else
            returnRespond(dkjson.encode({ error = 'Could not find slot for type', details = args.type }))
        end

    elseif args.cmd == 'getCraftedMods' then
        local response = dkjson.encode(data.masterMods or {})
        debugRespond('craft mods length: ' .. #response)
        returnRespond(response)

    else
        returnRespond('unrecognized command ' .. args.cmd)
    end
end

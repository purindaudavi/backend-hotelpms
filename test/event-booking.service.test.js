const assert = require("node:assert/strict");
const test = require("node:test");
const Event = require("../db_models/create-event.model");
const { applyEventPayload, requireEventVersion, eventInterval, eventDateFilter, ensureVenueIsAvailable } = require("../services/event-booking.service");
const { authorizePropertyRequest } = require("../services/property-permissions.service");
const { activityFilter, ENTITY_TYPES } = require("../services/activity-log.service");

function event(fields = {}) {
  return new Event({ property_id: "hotel-test", title: "Dinner", venue: "Garden Hall", event_date: "2026-11-29",
    start_time: "22:00", end_time: "23:00", owner: "Organiser", ...fields });
}
test("legacy same-day events default their end date and serialize without internal fields", async () => {
  const record = event(); await record.validate();
  assert.equal(record.end_date.toISOString().slice(0, 10), "2026-11-29");
  const json = record.toJSON(); assert.equal(json.venue_key, undefined); assert.equal(json.__v, undefined);
});
test("overnight events require an explicit next-day end date", async () => {
  await assert.rejects(event({end_time:"02:00"}).validate(), /End time/);
  const record = event({end_date:"2026-11-30",end_time:"02:00"}); await record.validate();
  assert.equal((eventInterval(record).end - eventInterval(record).start) / 3600000, 4);
  for (const end_date of ["2026-11-28","2026-12-01"]) {
    await assert.rejects(event({end_date}).validate(), /start date or the following day/);
  }
});
test("API payload dates are strict and protected metadata cannot be overwritten", async () => {
  for (const date of ["2026-02-30","2026-11-29T10:00:00Z","bad",null]) {
    assert.throws(() => applyEventPayload(event(), {event_date:date}), {statusCode:400});
  }
  const record=event();
  applyEventPayload(record,{title:"New event",date:"2026-12-01",start:"09:00",end:"10:00",status:" Tentative ",property_id:"other",created_by:"forged"});
  await record.validate();
  assert.equal(record.property_id,"hotel-test");assert.equal(record.created_by,"");assert.equal(record.status,"tentative");
});
test("edits and deletes require the exact saved version", () => {
  for (const value of [undefined,null,""]) assert.throws(()=>requireEventVersion({__v:2},value),{statusCode:428});
  for (const value of [-1,1.5,"02",{},true]) assert.throws(()=>requireEventVersion({__v:2},value),{statusCode:400});
  assert.throws(()=>requireEventVersion({__v:2},1),{statusCode:409});
  assert.doesNotThrow(()=>requireEventVersion({__v:2},"2"));assert.doesNotThrow(()=>requireEventVersion({},0));
});
test("date queries include next-day overnight segments and old records without end_date", () => {
  const from=new Date("2026-11-30"),to=new Date("2026-12-01"),filter=eventDateFilter(from,to);
  assert.deepEqual(filter.$and[0],{event_date:{$lte:to}});
  assert.deepEqual(filter.$and[1].$or[1],{end_date:from,end_time:{$gt:"00:00"}});
  assert.deepEqual(filter.$and[1].$or[2],{end_date:{$exists:false},event_date:{$gte:from}});
  assert.deepEqual(eventDateFilter(null,null),{});
});
test("venue conflicts cover both dates, use half-open intervals and the transaction session", async t => {
  const overnight=event({end_date:"2026-11-30",end_time:"02:00"});await overnight.validate();
  const session={};
  t.mock.method(Event,"find",query=>{
    assert.equal(query.property_id,"hotel-test");assert.equal(query.venue_key,"garden hall");
    return {select(){return this;},session(value){assert.equal(value,session);return this;},async lean(){return [overnight.toObject()];}};
  });
  const next=event({event_date:"2026-11-30",start_time:"01:00",end_time:"03:00"});await next.validate();
  await assert.rejects(ensureVenueIsAvailable(next,session),{statusCode:409});
  next.start_time="02:00";await ensureVenueIsAvailable(next,session);
  const before=event({start_time:"21:00",end_time:"22:00"});await before.validate();await ensureVenueIsAvailable(before,session);
});
test("Front Desk can manage property events; Finance and Housekeeping cannot", () => {
  const id="0123456789abcdef01234567";
  const routes=[["GET","/events"],["GET","/events/venues"],["GET","/events/"+id],["POST","/events"],["PATCH","/events/"+id],["DELETE","/events/"+id]];
  for(const role of ["owner","administrator","front_desk","finance","housekeeping"]) for(const [method,path] of routes) {
    let passed=false, status;
    authorizePropertyRequest({propertyRole:role,propertyPermissions:[],method,path,body:{}},{status(value){status=value;return this;},json(){return this;}},()=>{passed=true;});
    assert.equal(passed,["owner","administrator","front_desk"].includes(role),role+" "+method+" "+path);
    if(!passed)assert.equal(status,403);
  }
});
test("events can be selected in the existing Activity Logs module filter", () => {
  assert.ok(ENTITY_TYPES.includes("event"));
  assert.deepEqual(activityFilter("hotel-test",{entity_type:"event"},"Asia/Colombo"),{property_id:"hotel-test",entity_type:"event"});
});

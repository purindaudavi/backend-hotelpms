// Opt-in MongoDB integration check. Only creates and removes uniquely named test fixtures.
require("dotenv").config({quiet:true});
const assert=require("node:assert/strict"),crypto=require("node:crypto"),mongoose=require("mongoose"),jwt=require("jsonwebtoken");
const {app}=require("../app");
const User=require("../db_models/user.model"),Property=require("../db_models/property.model"),Event=require("../db_models/create-event.model");
const Audit=require("../db_models/booking-log.model"),Guard=require("../db_models/inventory-guard.model");
const propertyId="codex-event-smoke-"+crypto.randomUUID(), userIds=Array.from({length:5},()=>new mongoose.Types.ObjectId());
const checks=[];let server,base,tokens;
const hardTimeout=setTimeout(()=>{console.error("Event smoke timed out; fixture: "+propertyId);process.exit(2);},90000);
async function request(path,method="GET",body,role=0){
  const response=await fetch(base+path,{method,headers:{"Content-Type":"application/json",...(role===null?{}:{Authorization:"Bearer "+tokens[role]}),"x-user-name":"Forged name"},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
  return {status:response.status,body:await response.json()};
}
const query="?property_id="+propertyId;
const payload={property_id:propertyId,title:"Temporary dinner",venue:"Garden Hall",event_date:"2026-11-29",start_time:"09:00",end_time:"10:00",owner:"Event organiser",status:"confirmed"};
function expect(result,status){assert.equal(result.status,status,JSON.stringify(result.body));return result.body;}
(async()=>{try{
  await mongoose.connect(process.env.mongoURI||process.env.MONGO_URI,{serverSelectionTimeoutMS:7000,connectTimeoutMS:5000});
  const names=["Owner","Front Desk","Finance","Housekeeping","Administrator"];
  await User.create(userIds.map((id,i)=>({_id:id,name:"Event Test "+names[i],email:propertyId+"-"+i+"@example.invalid",password:crypto.randomBytes(28).toString("hex"),mobile:"0700000000",role:"user"})));
  await Property.create({property_id:propertyId,owner_id:userIds[0],member_ids:userIds.slice(1),administrator_ids:[userIds[4]],staff_roles:userIds.slice(1,4).map((id,i)=>({user_id:id,role:["front_desk","finance","housekeeping"][i],...(i===2?{attendant_id:new mongoose.Types.ObjectId()}:{})})),
    info:{hotel_name:"Temporary event smoke property",address:"Test fixture",country_code:"LK",email:propertyId+"@example.invalid",home_currency:"LKR",timezone:"Asia/Colombo"}});
  tokens=userIds.map(id=>jwt.sign({id:String(id)},process.env.JWT_SECRET,{algorithm:"HS256",expiresIn:"10m"}));
  server=await new Promise(resolve=>{const listener=app.listen(0,"127.0.0.1",()=>resolve(listener));});base="http://127.0.0.1:"+server.address().port+"/api";
  expect(await request("/events"+query,"GET",undefined,null),401);
  for(const role of [2,3])expect(await request("/events"+query,"GET",undefined,role),403);
  expect(await request("/events?property_id=hotel-not-a-member"),403);
  checks.push("Anonymous, department and cross-property access denied");
  const created=expect(await request("/events","POST",payload,1),201).event;
  const stored=await Event.findById(created._id).lean();
  assert.equal(stored.created_by,"Event Test Front Desk");assert.equal(stored.property_id,propertyId);
  const metadata=expect(await request("/events/venues"+query),200);
  assert.equal(metadata.timezone,"Asia/Colombo");assert.deepEqual(metadata.venues,["Garden Hall"]);
  expect(await request("/events","POST",{...payload,start_time:"10:00",end_time:"09:00"}),400);
  expect(await request("/events","POST",{...payload,event_date:"2026-02-30"}),400);
  expect(await request("/events"+query+"&date_from=2026-12-01&date_to=2026-11-01"),400);
  expect(await request("/events","POST",{...payload,venue:"  garden   hall  ",start_time:"09:30",end_time:"10:30"}),409);
  checks.push("Front Desk create persists with verified actor; strict dates and normalized venue overlap enforced");
  const updated=expect(await request("/events/"+created._id+query,"PATCH",{title:"Updated dinner",version:created.version},4),200).event;
  assert.equal(updated.version,created.version+1);
  expect(await request("/events/"+created._id+query,"PATCH",{title:"Stale edit",version:created.version}),409);
  expect(await request("/events/"+created._id+query,"PATCH",{title:"Missing version"}),428);
  expect(await request("/events/"+created._id+query+"&version="+created.version,"DELETE"),409);
  expect(await request("/events/"+created._id+query,"DELETE"),428);
  assert.equal((await Event.findById(created._id)).title,"Updated dinner");
  checks.push("Administrator edit increments version; stale edits/deletes and missing versions blocked");
  const adjacent=expect(await request("/events","POST",{...payload,start_time:"10:00",end_time:"11:00",status:"tentative"}),201).event;
  const night=expect(await request("/events","POST",{...payload,venue:"Night Hall",start_time:"22:00",end_time:"02:00",end_date:"2026-11-30"}),201).event;
  expect(await request("/events","POST",{...payload,venue:"Night Hall",event_date:"2026-11-30",start_time:"01:00",end_time:"03:00",status:"blocked"}),409);
  expect(await request("/events","POST",{...payload,venue:"Night Hall",event_date:"2026-11-30",start_time:"02:00",end_time:"03:00"}),201);
  const nextDay=expect(await request("/events"+query+"&date_from=2026-11-30&date_to=2026-11-30"),200).events;
  assert.ok(nextDay.some(event=>event._id===night._id));
  expect(await request("/events","POST",{...payload,venue:"Midnight Hall",start_time:"23:00",end_time:"00:00",end_date:"2026-11-30"}),201);
  assert.equal(expect(await request("/events"+query+"&venue=Midnight%20Hall&date_from=2026-11-30&date_to=2026-11-30"),200).events.length,0);
  checks.push("Overnight events appear on both dates; next-day overlap rejected; adjacent and midnight boundaries correct");
  const raced=await Promise.all(Array.from({length:5},(_,i)=>request("/events","POST",{...payload,title:"Concurrent "+i,venue:"Concurrent Hall"})));
  assert.equal(raced.filter(result=>result.status===201).length,1,JSON.stringify(raced));
  assert.equal(raced.filter(result=>result.status===409).length,4);
  assert.equal(await Event.countDocuments({property_id:propertyId,venue_key:"concurrent hall"}),1);
  checks.push("Five simultaneous venue bookings: one saved, four rejected");
  // Legacy records remain readable and continue blocking the correct local interval.
  await Event.collection.updateOne({_id:new mongoose.Types.ObjectId(adjacent._id)},{$unset:{end_date:""}});
  const legacy=expect(await request("/events/"+adjacent._id+query),200).event;
  assert.equal(legacy.end_date,legacy.event_date);
  expect(await request("/events","POST",{...payload,start_time:"10:15",end_time:"10:45"}),409);
  checks.push("Existing events without end_date remain readable and protected");
  const page=expect(await request("/events"+query+"&limit=2&page=2"),200);
  assert.equal(page.count,2);assert.ok(page.pages>=3);assert.equal(page.page,2);
  expect(await request("/events/"+created._id+query+"&version="+updated.version,"DELETE",undefined,1),200);
  assert.equal(await Event.findById(created._id),null);
  const logs=await Audit.find({property_id:propertyId,entity_type:"event",entity_id:created._id}).sort({created_at:1}).lean();
  assert.deepEqual(logs.map(log=>log.action),["event_created","event_updated","event_deleted"]);
  assert.equal(logs[0].actor.name,"Event Test Front Desk");assert.equal(logs[1].actor.name,"Event Test Administrator");
  assert.ok(logs[1].changes.some(change=>change.field==="title"&&change.to==="Updated dinner"));
  const activity=expect(await request("/activity-logs"+query+"&entity_type=event"),200);
  assert.ok(activity.logs.some(log=>log.action==="event_deleted"));
  checks.push("Pagination, Front Desk delete and retained event Activity Logs verified");
  // Audit and event writes are atomic, including a failed activity write.
  const original=Audit.create;Audit.create=async()=>{throw Object.assign(Error("Test audit unavailable"),{statusCode:503});};
  try {expect(await request("/events","POST",{...payload,venue:"Rollback Hall"}),503);}finally{Audit.create=original;}
  assert.equal(await Event.countDocuments({property_id:propertyId,venue_key:"rollback hall"}),0);
  checks.push("Failed activity write rolls back event save");
  console.log(JSON.stringify({passed:checks.length,checks},null,2));
}catch(error){console.error(JSON.stringify({failed:error.message,fixture:propertyId,checks},null,2));process.exitCode=1;}
finally{
  if(server)await new Promise(resolve=>server.close(resolve));
  if(mongoose.connection.readyState===1){
    await Event.deleteMany({property_id:propertyId});await Audit.deleteMany({property_id:propertyId});await Guard.deleteMany({_id:propertyId});
    await Property.deleteMany({property_id:propertyId});await User.deleteMany({_id:{$in:userIds}});
    const remaining=await Event.countDocuments({property_id:propertyId})+await Audit.countDocuments({property_id:propertyId})+await Guard.countDocuments({_id:propertyId})+await Property.countDocuments({property_id:propertyId})+await User.countDocuments({_id:{$in:userIds}});
    assert.equal(remaining,0);console.log("Temporary fixture cleanup verified.");
  }
  await mongoose.disconnect();clearTimeout(hardTimeout);
}})();

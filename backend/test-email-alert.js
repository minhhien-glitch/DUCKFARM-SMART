'use strict';
const assert=require('node:assert/strict'),R=require('./email-alert-rules'),M=require('./email-alert-mail'),C=require('./email-alert-routes').config;
let n=0;function test(name,fn){fn();console.log('PASS',name);n++;}
const now=new Date('2026-12-27T20:00:00Z');
const rows=[
 {MaChuong:9,TenChuong:'A01',SucChua:850,MaDan:8,SoLuong:611,TrangThaiDan:'Đã hoàn thành'},
 {MaChuong:9,TenChuong:'A01',SucChua:850,MaDan:13,SoLuong:187,TrangThaiDan:'Dang nuoi'},
 {MaChuong:9,TenChuong:'A01',SucChua:850,MaDan:22,SoLuong:379,TrangThaiDan:'Đang nuôi'},
 {MaChuong:11,TenChuong:'B01',SucChua:900,MaDan:10,SoLuong:679,TrangThaiDan:'Dang nuoi'},
 {MaChuong:11,TenChuong:'B01',SucChua:900,MaDan:14,SoLuong:175,TrangThaiDan:'Đang nuôi'},
 {MaChuong:10,TenChuong:'A02',SucChua:750,MaDan:null,SoLuong:null,TrangThaiDan:null}
];
const env={DF_ALERT_ENABLED:'1',DF_ALERT_EXPECT_DB:'DUCKFARM_SMART_TEST',DF_ALERT_SMTP_USER:'example@gmail.com',DF_ALERT_SMTP_PASS:'abcdefghijklmnop',DF_ALERT_SECRET:'a'.repeat(64)};
const pref={recipientName:'Test',farm:'Trang trai',role:'owner',frequency:'incident',topics:['capacity'],consent:true};
const ie={DF_ALERT_IOT_ENABLED:'1',DF_ALERT_IOT_CLOCK:'UTC',DF_ALERT_TEMP_MIN:'10',DF_ALERT_TEMP_MAX:'20',DF_ALERT_RH_MIN:'20',DF_ALERT_RH_MAX:'70',DF_ALERT_IOT_MAX_AGE_MIN:'15'};
const invite={DF_ALERT_DEMO_MODE:'1',DF_ALERT_INVITE_CODE:'abcd12345678',DF_ALERT_INVITE_UNTIL:new Date(now.getTime()+3600000).toISOString()};
test('capacity 854/900 90%, A01 history excluded',()=>{const a=R.capacityAlerts(rows,90,now);assert.equal(a.length,1);assert.match(a[0].rows[1][1],/854 \/ 900/);assert.match(a[0].key,/2026-12-28$/);});
test('barn summary agrees with allocation',()=>assert.equal(R.summarizeBarns(rows).find(x=>x.id===9).count,566));
test('flock summary excludes closed and includes unassigned',()=>assert.deepEqual(R.summarizeFlocks([{SoLuong:611,TrangThai:'Da hoan thanh'},{SoLuong:100,TrangThai:'Đang nuôi'}]),{ducks:100,flocks:1}));
test('exact threshold sends',()=>assert.equal(R.capacityAlerts([{MaChuong:1,SucChua:100,MaDan:1,SoLuong:90,TrangThaiDan:'Đang nuôi'}],90,now).length,1));
test('below threshold no alert',()=>assert.equal(R.capacityAlerts(rows,100,now).length,0));
test('duplicate allocation rejected',()=>assert.throws(()=>R.capacityAlerts([...rows,rows[0]],90)));
test('unknown status rejected',()=>assert.throws(()=>R.capacityAlerts([{...rows[1],TrangThaiDan:'???'}],90)));
test('invalid capacity rejected',()=>assert.throws(()=>R.capacityAlerts([{...rows[1],SucChua:0}],90)));
test('same event/day dedupe key stable',()=>assert.equal(R.capacityAlerts(rows,90,now)[0].key,R.capacityAlerts(rows,90,new Date(now.getTime()+60000))[0].key));
test('disabled config default',()=>assert.equal(C({}),null));
test('safe allowlist',()=>{const c=C({...env,DF_ALERT_ALLOWED_EMAILS:'judge@example.com'});assert.deepEqual(c.allowed,['example@gmail.com','judge@example.com']);assert(!R.permitted(c,'outsider@example.com'));});
test('production blocked by default',()=>assert.throws(()=>C({...env,DF_ALERT_EXPECT_DB:'DUCKFARM_SMART'})));
test('production invite separately blocked',()=>assert.throws(()=>C({...env,...invite,DF_ALERT_EXPECT_DB:'DUCKFARM_SMART',DF_ALERT_ALLOW_PRODUCTION:'1'},now.getTime())));
test('invite valid only before expiration',()=>{const c=C({...env,...invite},now.getTime());assert(R.invitationValid(c,invite.DF_ALERT_INVITE_CODE,now.getTime()));assert(!R.invitationValid(c,'wrong',now.getTime()));assert(!R.invitationValid(c,invite.DF_ALERT_INVITE_CODE,now.getTime()+3600000));assert.equal(c.invite.maxGuests,3);});
test('invite outside demo rejected',()=>assert.throws(()=>C({...env,...invite,DF_ALERT_DEMO_MODE:'0'},now.getTime())));
test('no consent rejected',()=>assert.throws(()=>R.settings({...pref,consent:false},['capacity'])));
test('unsupported topic rejected',()=>assert.throws(()=>R.settings({...pref,topics:['health']},['capacity'])));
test('OTP hash safe comparison',()=>{const h=R.otpHash(env.DF_ALERT_SECRET,'a'.repeat(32),'123456');assert(R.sameHash(h,h));assert(!R.sameHash(h,R.otpHash(env.DF_ALERT_SECRET,'a'.repeat(32),'123457')));});
test('IoT disabled by default',()=>assert.deepEqual(C(env).topics,['capacity']));
test('IoT requires clock and explicit values',()=>assert.throws(()=>C({...env,DF_ALERT_IOT_ENABLED:'1'})));
test('fresh out of range temperature triggers',()=>{const c=C({...env,...ie});const row={MaChuong:9,MaThietBi:'sensor',NhietDo:25,DoAm:50,ThoiGianDo:new Date(now.getTime()-60000)};assert.equal(R.environmentAlerts([row],c,now).length,1);assert.equal(R.environmentAlerts([{...row,NhietDo:15}],c,now).length,0);assert.equal(R.environmentAlerts([{...row,ThoiGianDo:new Date(now.getTime()-3600000)}],c,now).length,0);});
test('VN clock conversion and future rejection',()=>{const c=C({...env,...ie,DF_ALERT_IOT_CLOCK:'VN'});assert.equal(R.readingAge({ThoiGianDo:new Date(now.getTime()+7*3600000-60000)},c,now).delta,60000);assert.equal(R.readingAge({ThoiGianDo:new Date(now.getTime()+8*3600000)},c,now),null);});
test('HTML mail escapes user and data, preserves plain text',()=>{const m=M.message({title:'Report',lead:'<script>x</script>',rows:[['<name>','&body']]},'TEST');assert(!m.html.includes('<script>'));assert(m.html.includes('&lt;script&gt;'));assert(m.text.includes('<script>'));assert.match(m.subject,/^\[TEST\]/);});
test('guest scope expires and cannot carry into another invitation',()=>{const c=C({...env,...invite},now.getTime());const pref={guestUntil:c.invite.until,guestSession:c.invite.hash};assert(R.permitted(c,'judge@example.com',pref,now.getTime()));assert(!R.permitted(c,'judge@example.com',null,now.getTime()));assert(!R.permitted(c,'judge@example.com',pref,c.invite.until));assert(!R.permitted({...c,invite:{...c.invite,until:c.invite.until+60000}},'judge@example.com',pref,now.getTime()));});
const {iotSnapshot,freshIotRows}=require('./email-alert-routes');
test('new sample during report query is fresh against subsequent SQL clock',()=>{
 const c=C({...env,...ie});
 const row={MaChuong:13,MaThietBi:'ESP32_01',NhietDo:25,DoAm:50,ThoiGianDo:'2026-12-28T04:28:59.996Z'};
 const before=new Date('2026-12-28T04:28:59.800Z');
 const snapshot=iotSnapshot({recordsets:[[row],[{KiemTraUTC:'2026-12-28T04:29:00.3470000Z'}]]});
 assert.equal(R.readingAge(row,c,before),null);
 assert.equal(R.readingAge(row,c,snapshot.now).delta,351);
 assert.equal(freshIotRows(snapshot,c).length,1);
 assert.equal(R.environmentAlerts(snapshot.rows,c,snapshot.now).length,1);
});
test('SQL clock filters old and genuinely future readings',()=>{
 const c=C({...env,...ie});
 const base={MaChuong:13,MaThietBi:'ESP32_01',NhietDo:25,DoAm:50};
 const snapshot=iotSnapshot({recordsets:[[{...base,ThoiGianDo:'2026-12-28T03:29:00Z'},{...base,ThoiGianDo:'2026-12-28T04:30:00Z'}],[{KiemTraUTC:'2026-12-28T04:29:00.347Z'}]]});
 assert.equal(freshIotRows(snapshot,c).length,0);
 assert.equal(R.environmentAlerts(snapshot.rows,c,snapshot.now).length,0);
});
test('missing or invalid SQL clock fails closed',()=>{
 assert.throws(()=>iotSnapshot({recordsets:[[]]}));
 assert.throws(()=>iotSnapshot({recordsets:[[],[{KiemTraUTC:'invalid'}]]}));
 assert.throws(()=>iotSnapshot({recordsets:[[],[{KiemTraUTC:null}]]}));
});
console.log('TOTAL',n,'passing; no database or real email used.');

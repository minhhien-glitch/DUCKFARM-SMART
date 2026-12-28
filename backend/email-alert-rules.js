'use strict';
const crypto=require('node:crypto');
const {dfStatus,dfCount,dfPositiveId}=require('./phanbo-rules');
const fail=(message,status=400)=>Object.assign(new Error(message),{httpStatus:status});
function emailValue(v){
 const s=typeof v==='string'?v.trim().toLowerCase():'';
 if(s.length>254||!/^[-a-z0-9.!#$%&'*+/=?^_`{|}~]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(s))throw fail('Email không hợp lệ.');
 return s;
}
function settings(b,topics){
 if(!b||b.consent!==true||typeof b.recipientName!=='string'||!b.recipientName.trim()||b.recipientName.trim().length>100)throw fail('Nhập tên và xác nhận đồng ý nhận thư.');
 const farm=typeof b.farm==='string'?b.farm.trim():'';
 if(farm.length>150||!['','owner','manager','technician','other'].includes(b.role)||b.frequency!=='incident'||!Array.isArray(b.topics)||!b.topics.length||new Set(b.topics).size!==b.topics.length||b.topics.some(t=>!topics.includes(t)))throw fail('Chỉ chọn các loại cảnh báo đã bật.');
 return {schema:1,recipientName:b.recipientName.trim(),farm,role:b.role,frequency:'incident',topics:[...b.topics],consent:true};
}
function otpHash(secret,nonce,code){return crypto.createHmac('sha256',secret).update(nonce+':'+code).digest('hex');}
function sameHash(a,b){return typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
const vnDay=(now=new Date())=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
function summarizeBarns(rows){
 const barns=new Map(),pairs=new Set();
 for(const row of rows){
  if(!dfPositiveId(row.MaChuong)||!dfPositiveId(row.SucChua))throw Error('Sức chứa chuồng không hợp lệ.');
  const id=Number(row.MaChuong);
  if(!barns.has(id))barns.set(id,{id,name:String(row.TenChuong||'Chuồng '+id),capacity:Number(row.SucChua),count:0});
  const barn=barns.get(id);
  if(barn.capacity!==Number(row.SucChua))throw Error('Sức chứa chuồng không nhất quán.');
  if(row.MaDan==null){if(row.SoLuong!=null)throw Error('Thiếu mã lứa');continue;}
  const key=id+':'+row.MaDan;
  if(!dfPositiveId(row.MaDan)||!dfCount(row.SoLuong)||Number(row.SoLuong)<=0||pairs.has(key))throw Error('Phân bổ không hợp lệ.');
  pairs.add(key);
  const status=dfStatus(row.TrangThaiDan);
  if(status==='Đã hoàn thành')continue;
  if(!['Đang nuôi','Sắp xuất bán'].includes(status))throw Error('Trạng thái lứa chưa rõ; dừng cảnh báo.');
  barn.count+=Number(row.SoLuong);
 }
 return [...barns.values()];
}
function summarizeFlocks(rows){
 let ducks=0,flocks=0;
 for(const r of rows){
  if(!dfCount(r.SoLuong))throw Error('Số lượng lứa không hợp lệ');
  const status=dfStatus(r.TrangThai);
  if(status==='Đã hoàn thành')continue;
  if(!['Đang nuôi','Sắp xuất bán'].includes(status))throw Error('Trạng thái lứa chưa rõ.');
  ducks+=Number(r.SoLuong);flocks++;
 }
 return {ducks,flocks};
}
function capacityAlerts(rows,threshold,now=new Date()){
 if(!Number.isFinite(threshold)||threshold<=0||threshold>100)throw Error('Ngưỡng sức chứa không hợp lệ.');
 return summarizeBarns(rows).filter(b=>b.count*100>=threshold*b.capacity).map(b=>({
  key:'capacity:'+b.id+':'+vnDay(now),topic:'capacity',subject:'Cảnh báo sức chứa '+b.name,
  text:b.name+' đang phân bổ '+b.count+' / '+b.capacity+' con ('+(100*b.count/b.capacity).toFixed(1)+'%). Ngưỡng cấu hình: '+threshold+'%. Vui lòng đối chiếu số liệu.',
  rows:[['Chuồng',b.name],['Số lượng',b.count+' / '+b.capacity+' con'],['Tỷ lệ sử dụng',(100*b.count/b.capacity).toFixed(1)+'%'],['Ngưỡng',threshold+'%']]
 }));
}
function readingAge(row,cfg,now=new Date()){
 if(!cfg?.iotClock)return null;
 let ms=new Date(row.ThoiGianDo).getTime();
 if(cfg.iotClock==='VN')ms-=7*3600000;
 const delta=now.getTime()-ms;
 if(!Number.isFinite(ms)||delta<0)return null;
 return {time:new Date(ms),delta};
}
function environmentAlerts(rows,cfg,now=new Date()){
 const range=cfg.environment;if(!range)return [];
 return rows.flatMap(r=>{
  if(!dfPositiveId(r.MaChuong)||!r.MaThietBi||r.NhietDo==null||r.DoAm==null||!Number.isFinite(Number(r.NhietDo))||!Number.isFinite(Number(r.DoAm)))return [];
  const t=Number(r.NhietDo),h=Number(r.DoAm);if(h<0||h>100)return [];
  const age=readingAge(r,cfg,now);if(!age||age.delta>range.maxAgeMin*60000)return [];
  if(t>=range.tempMin&&t<=range.tempMax&&h>=range.rhMin&&h<=range.rhMax)return [];
  const id=crypto.createHash('sha256').update(String(r.MaThietBi)+':'+r.MaChuong).digest('hex').slice(0,24);
  return [{key:'environment:'+id+':'+vnDay(now),topic:'environment',subject:'Cảnh báo môi trường '+String(r.TenChuong||r.MaChuong),
   text:'Thiết bị '+String(r.MaThietBi)+' vừa ghi nhận số đo vượt ngưỡng đã cấu hình. Vui lòng kiểm tra tại chuồng.',
   rows:[['Thiết bị',String(r.MaThietBi)],['Chuồng',String(r.TenChuong||r.MaChuong)],['Nhiệt độ',t+' °C (ngưỡng '+range.tempMin+'–'+range.tempMax+' °C)'],['Độ ẩm',h+'% (ngưỡng '+range.rhMin+'–'+range.rhMax+'%)'],['Thời điểm đo',new Intl.DateTimeFormat('vi-VN',{timeZone:'Asia/Ho_Chi_Minh',dateStyle:'short',timeStyle:'medium'}).format(age.time)]]}];
 });
}
function permitted(cfg,email,pref,now=Date.now()){
 return cfg.allowed.includes(email)||Boolean(cfg.invite&&now<cfg.invite.until&&pref?.guestUntil===cfg.invite.until&&sameHash(pref?.guestSession,cfg.invite.hash));
}
function invitationValid(cfg,code,now=Date.now()){
 if(!cfg.invite||now>=cfg.invite.until||typeof code!=='string'||code.length>100)return false;
 return sameHash(otpHash(cfg.secret,'invite',code),cfg.invite.hash);
}
module.exports={fail,emailValue,settings,otpHash,sameHash,vnDay,summarizeBarns,summarizeFlocks,capacityAlerts,readingAge,environmentAlerts,permitted,invitationValid};

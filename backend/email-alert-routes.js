'use strict';
const crypto=require('node:crypto');
const R=require('./email-alert-rules');
const M=require('./email-alert-mail');
// Read the SQL clock AFTER retrieving the latest rows, not before starting the query.
// ISO timestamps avoid implicit timezone conversion by the SQL driver or Node process.
const iotSQL=`WITH Latest AS(SELECT MaThietBi,MaChuong,NhietDo,DoAm,ThoiGianDo,ROW_NUMBER() OVER(PARTITION BY MaThietBi,MaChuong ORDER BY ThoiGianDo DESC,MaDo DESC) rn FROM dbo.DuLieuIoT)
 SELECT l.MaThietBi,l.MaChuong,l.NhietDo,l.DoAm,CONVERT(varchar(33),l.ThoiGianDo,126)+'Z' AS ThoiGianDo,b.TenChuong FROM Latest l JOIN dbo.ChuongTrai b ON b.MaChuong=l.MaChuong WHERE l.rn=1 ORDER BY l.ThoiGianDo DESC;
 SELECT CONVERT(varchar(33),SYSUTCDATETIME(),126)+'Z' AS KiemTraUTC;`;
function iotSnapshot(result){
 const rows=result?.recordsets?.[0],clock=result?.recordsets?.[1];
 if(!Array.isArray(rows)||clock?.length!==1||typeof clock[0]?.KiemTraUTC!=='string')throw Error('Thiếu thời gian kiểm tra IoT từ SQL.');
 const now=new Date(clock[0].KiemTraUTC);
 if(!Number.isFinite(now.getTime()))throw Error('Thời gian kiểm tra IoT từ SQL không hợp lệ.');
 return {rows,now};
}
async function readIotSnapshot(pool){return iotSnapshot(await pool.request().query(iotSQL));}
function freshIotRows(snapshot,cfg){
 return snapshot.rows.filter(x=>{const age=R.readingAge(x,cfg,snapshot.now);return age&&age.delta<=((cfg.environment?.maxAgeMin||15)*60000)&&x.NhietDo!=null&&x.DoAm!=null&&Number.isFinite(Number(x.NhietDo))&&Number.isFinite(Number(x.DoAm))&&Number(x.DoAm)>=0&&Number(x.DoAm)<=100;});
}
function config(env=process.env,now=Date.now()){
 if(env.DF_ALERT_ENABLED!=='1')return null;
 const email=R.emailValue(env.DF_ALERT_SMTP_USER);
 const allowed=[...new Set([email,...String(env.DF_ALERT_ALLOWED_EMAILS||env.DF_ALERT_RECIPIENT||'').split(',').filter(x=>x.trim()).map(R.emailValue)])];
 if(allowed.length>6)throw Error('Tối đa 6 email được cấp phép trong pilot.');
 const expected=env.DF_ALERT_EXPECT_DB;
 if(expected!=='DUCKFARM_SMART_TEST'&&!(expected==='DUCKFARM_SMART'&&env.DF_ALERT_ALLOW_PRODUCTION==='1'))throw Error('Thiếu xác nhận database.');
 const pass=String(env.DF_ALERT_SMTP_PASS||'').replace(/\s/g,'');
 const secret=String(env.DF_ALERT_SECRET||'');
 if(pass.length!==16||!(/^[0-9a-f]{64}$/i.test(secret)))throw Error('Thiếu SMTP hoặc secret.');
 const cap=Number(env.DF_ALERT_CAPACITY_PERCENT||90);
 if(!Number.isFinite(cap)||cap<=0||cap>100)throw Error('Ngưỡng sức chứa sai.');
 const demo=env.DF_ALERT_DEMO_MODE==='1';
 const iotClock=env.DF_ALERT_IOT_CLOCK==='UTC'||env.DF_ALERT_IOT_CLOCK==='VN'?env.DF_ALERT_IOT_CLOCK:env.DF_ALERT_IOT_UTC_CONFIRMED==='1'?'UTC':null;
 let environment=null;
 if(env.DF_ALERT_IOT_ENABLED==='1'){
  if(!iotClock)throw Error('Chưa xác nhận múi giờ IoT.');
  const vals=['DF_ALERT_TEMP_MIN','DF_ALERT_TEMP_MAX','DF_ALERT_RH_MIN','DF_ALERT_RH_MAX','DF_ALERT_IOT_MAX_AGE_MIN'];
  if(vals.some(k=>env[k]==null||env[k]===''||!Number.isFinite(Number(env[k]))))throw Error('Thiếu ngưỡng môi trường đã xác nhận.');
  const [tempMin,tempMax,rhMin,rhMax,maxAgeMin]=vals.map(k=>Number(env[k]));
  if(tempMin>=tempMax||rhMin<0||rhMax>100||rhMin>=rhMax||maxAgeMin<=0||maxAgeMin>1440)throw Error('Ngưỡng môi trường sai.');
  environment={tempMin,tempMax,rhMin,rhMax,maxAgeMin};
 }
 let invite=null;
 if(env.DF_ALERT_INVITE_CODE){
  if(!demo||expected==='DUCKFARM_SMART'&&env.DF_ALERT_INVITE_PRODUCTION!=='1')throw Error('Mã mời chỉ dùng trong trình diễn đã được cho phép.');
  const code=String(env.DF_ALERT_INVITE_CODE);
  const until=Date.parse(env.DF_ALERT_INVITE_UNTIL||'');
  if(!/^[A-Za-z0-9_-]{12,64}$/.test(code)||!Number.isFinite(until)||until>now+4*3600000)throw Error('Mã mời/giờ hết hạn không hợp lệ.');
  if(until>now)invite={hash:R.otpHash(secret,'invite',code),until,maxGuests:3};
 }
 return {email,allowed,expected,pass,secret,cap,demo,iotClock,environment,invite,topics:environment?['capacity','environment']:['capacity'],worker:env.DF_ALERT_WORKER==='1',interval:demo?15000:60000};
}
module.exports=function mountEmailAlertRoutes(app,{sql,getPool,requireWriteAuth,env=process.env,makeTransport}={}){
 if(!app||!sql||typeof getPool!=='function'||typeof requireWriteAuth!=='function')throw Error('Thiếu tích hợp API.');
 const prefix='/api/canhbaoemail';
 let cfg=null,transport=null,scanning=false;
 try{
  cfg=config(env);
  if(cfg)transport=(makeTransport||require('nodemailer').createTransport)({service:'gmail',auth:{user:cfg.email,pass:cfg.pass},connectionTimeout:15000,greetingTimeout:15000,socketTimeout:20000});
 }catch(e){cfg=null;console.error('[email-alert] Cấu hình chưa hợp lệ. Đã tắt chức năng.');}
 const test=()=>cfg?.expected==='DUCKFARM_SMART_TEST';
 const mode=()=>test()?'TEST':cfg.demo?'TRÌNH DIỄN':'';
 const label=()=>test()?'Dữ liệu từ cơ sở dữ liệu TEST; không phải cảnh báo sản xuất.':cfg.demo?'Ngưỡng dùng trong trình diễn; không phải tiêu chuẩn chăn nuôi.':'';
 function requireEnabled(){if(!cfg||!transport)throw R.fail('Dịch vụ cảnh báo chưa được cấu hình.',503);}
 async function checkedPool(){
  requireEnabled();const p=await getPool();
  const r=await p.request().query("SELECT DB_NAME() AS Db, OBJECT_ID(N'dbo.DangKyCanhBaoEmail',N'U') AS Dk, OBJECT_ID(N'dbo.NhatKyCanhBaoEmail',N'U') AS Nk");
  const x=r.recordset[0];if(!x||x.Db!==cfg.expected||!x.Dk||!x.Nk)throw R.fail('Database hoặc schema cảnh báo không đúng. Đã dừng.',503);
  return p;
 }
 async function txRun(fn){
  const pool=await checkedPool(),tx=new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try{const result=await fn(tx);await tx.commit();return result;}catch(e){try{await tx.rollback();}catch{}throw e;}
 }
 const reqTx=(tx,email)=>new sql.Request(tx).input('email',sql.NVarChar(254),email);
 const reqPool=(p,email)=>p.request().input('email',sql.NVarChar(254),email);
 const wrap=fn=>async(req,res)=>{res.set('Cache-Control','no-store');try{await fn(req,res);}catch(e){
  const status=e.httpStatus||500;if(status===500)console.error('[email-alert] api error',String(e.code||e.number||'UNKNOWN').slice(0,50));
  res.status(status).json({message:status===500?'Không xử lý được yêu cầu cảnh báo.':e.message});
 }};
 async function send(email,subject,text,html){
  const r=await transport.sendMail({from:{name:'DUCKFARM SMART',address:cfg.email},to:email,subject,text,html});
  if(!r.accepted?.some(v=>String(v).toLowerCase()===email))throw Error('SMTP chưa chấp nhận thư.');
 }
 app.get(prefix+'/status',requireWriteAuth,wrap(async(req,res)=>{
  if(!cfg)return res.json({enabled:false,topics:[]});
  await checkedPool();
  res.json({enabled:true,version:2,topics:cfg.topics,capacityPercent:cfg.cap,test:test(),demo:cfg.demo,frequency:'incident',worker:cfg.worker,inviteAvailable:Boolean(cfg.invite&&Date.now()<cfg.invite.until),welcome:true,iot:cfg.environment||null,intervalSeconds:cfg.interval/1000});
 }));
 app.post(prefix+'/request',requireWriteAuth,wrap(async(req,res)=>{
  requireEnabled();const email=R.emailValue(req.body?.email),action=req.body?.action;
  if(!['enable','disable'].includes(action))throw R.fail('Thao tác không hợp lệ.');
  if(action==='enable'&&!cfg.allowed.includes(email)&&!R.invitationValid(cfg,req.body?.inviteCode))throw R.fail('Email chưa được cấp phép. Hỏi quản trị viên mã mời trình diễn.',403);
  const pending=action==='enable'?{action,settings:R.settings(req.body,cfg.topics)}:{action};
  if(action==='enable'&&!cfg.allowed.includes(email))Object.assign(pending.settings,{guestUntil:cfg.invite.until,guestSession:cfg.invite.hash});
  const id=crypto.randomBytes(16).toString('hex'),code=String(crypto.randomInt(100000,1000000)),hash=R.otpHash(cfg.secret,id,code);
  await txRun(async tx=>{
   // Small pilot table; one lock makes guest-slot accounting, resend and OTP reservation atomic.
   const q=await new sql.Request(tx).query(`SELECT Email,DangHoatDong,XacMinhUTC,
    CASE WHEN LanYeuCauUTC>DATEADD(second,-120,SYSUTCDATETIME()) THEN 1 ELSE 0 END AS Cooldown,
    CASE WHEN NgayYeuCauUTC=CONVERT(date,SYSUTCDATETIME()) THEN SoYeuCauTrongNgay ELSE 0 END AS TodayRequests
    FROM dbo.DangKyCanhBaoEmail WITH(TABLOCKX,HOLDLOCK);`);
   const old=q.recordset.find(r=>String(r.Email).toLowerCase()===email);
   if(action==='disable'&&(!old||!old.XacMinhUTC))throw R.fail('Email chưa có đăng ký được xác minh.',400);
   if(action==='enable'&&!cfg.allowed.includes(email)&&!old&&q.recordset.filter(r=>!cfg.allowed.includes(String(r.Email).toLowerCase())).length>=cfg.invite.maxGuests)throw R.fail('Đã hết lượt email khách trình diễn.',429);
   if(old?.Cooldown||Number(old?.TodayRequests||0)>=5)throw R.fail('Chờ ít nhất 2 phút; tối đa 5 yêu cầu mã mỗi ngày.',429);
   await reqTx(tx,email).input('pending',sql.NVarChar(2000),JSON.stringify(pending)).input('id',sql.Char(32),id).input('hash',sql.Char(64),hash).query(`IF NOT EXISTS(SELECT 1 FROM dbo.DangKyCanhBaoEmail WHERE Email=@email)
    INSERT dbo.DangKyCanhBaoEmail(Email) VALUES(@email);
    UPDATE dbo.DangKyCanhBaoEmail SET CauHinhCho=@pending,MaYeuCau=@id,MaXacMinhHash=@hash,HetHanUTC=DATEADD(minute,10,SYSUTCDATETIME()),SoLanThu=0,LanYeuCauUTC=SYSUTCDATETIME(),
    SoYeuCauTrongNgay=CASE WHEN NgayYeuCauUTC=CONVERT(date,SYSUTCDATETIME()) THEN SoYeuCauTrongNgay+1 ELSE 1 END,NgayYeuCauUTC=CONVERT(date,SYSUTCDATETIME()),CapNhatUTC=SYSUTCDATETIME() WHERE Email=@email;`);
  });
  try{const m=M.message({title:'Mã xác nhận cảnh báo email',lead:'Mã để '+(action==='disable'?'ngừng nhận':'đăng ký nhận')+' cảnh báo: '+code,rows:[['Mã xác minh',code],['Hiệu lực','10 phút']],detail:['Không chia sẻ mã. Nếu không yêu cầu, hãy bỏ qua thư.'],footer:'Việc nhận mã không có nghĩa là bạn đã đăng ký.',label:label()},mode());await send(email,m.subject,m.text,m.html);}
  catch(e){console.error('[email-alert] OTP failed',String(e.code||'UNKNOWN').slice(0,50));throw R.fail('Chưa gửi được mã. Chờ 2 phút rồi thử lại.',503);}
  res.json({requestId:id,expiresIn:600,message:'Đã gửi mã xác nhận. Kiểm tra hộp thư đến.'});
 }));
 async function deliver(email,a){
  const subject=String(a.subject).replace(/[\r\n]+/g,' ').slice(0,190);
  const claimed=await txRun(async tx=>{
   const q=await reqTx(tx,email).input('event',sql.NVarChar(150),a.key).input('topic',sql.NVarChar(30),a.topic).input('subject',sql.NVarChar(200),subject).query(`IF EXISTS(SELECT 1 FROM dbo.DangKyCanhBaoEmail WITH(UPDLOCK,HOLDLOCK) WHERE Email=@email AND DangHoatDong=1 AND XacMinhUTC IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM dbo.NhatKyCanhBaoEmail WITH(UPDLOCK,HOLDLOCK) WHERE Email=@email AND KhoaSuKien=@event)
    BEGIN INSERT dbo.NhatKyCanhBaoEmail(Email,KhoaSuKien,LoaiCanhBao,TieuDe) VALUES(@email,@event,@topic,@subject); SELECT 1 AS Claimed; END
    ELSE SELECT 0 AS Claimed;`);
   return q.recordset[0].Claimed===1;
  });
  if(!claimed)return 'skipped';
  let state='accepted',errCode=null;
  const p=await checkedPool();
  try{
   const sub=(await reqPool(p,email).query('SELECT CauHinh FROM dbo.DangKyCanhBaoEmail WHERE Email=@email AND DangHoatDong=1 AND XacMinhUTC IS NOT NULL')).recordset[0];
   const pref=sub?JSON.parse(sub.CauHinh):null;
   if(!pref?.consent||!R.permitted(cfg,email,pref)||a.topic!=='welcome'&&!pref.topics.includes(a.topic))state='cancelled';
   else{const m=M.message({title:subject,lead:a.text,rows:a.rows,detail:a.detail,label:label()},mode());await send(email,m.subject,m.text,m.html);}
  }catch(e){state='failed';errCode=String(e.code||'SMTP_ERROR').slice(0,50);}
  await reqPool(p,email).input('state',sql.VarChar(16),state).input('err',sql.VarChar(50),errCode).input('event',sql.NVarChar(150),a.key).query('UPDATE dbo.NhatKyCanhBaoEmail SET TrangThai=@state,MaLoi=@err,KetThucUTC=SYSUTCDATETIME() WHERE Email=@email AND KhoaSuKien=@event;');
  return state==='cancelled'?'skipped':state;
 }
 const barnSQL=`SELECT b.MaChuong,b.TenChuong,b.SucChua,p.MaDan,p.SoLuong,f.TrangThai AS TrangThaiDan FROM dbo.ChuongTrai b LEFT JOIN dbo.PhanBoDanVit p ON p.MaChuong=b.MaChuong LEFT JOIN dbo.DanVit f ON f.MaDan=p.MaDan ORDER BY b.MaChuong,p.MaDan;`;
 async function welcome(email,name){
  const p=await checkedPool(),now=new Date(),q=await p.request().query('SELECT SoLuong,TrangThai FROM dbo.DanVit;'+barnSQL);
  const f=R.summarizeFlocks(q.recordsets[0]),b=R.summarizeBarns(q.recordsets[1]),used=b.reduce((a,x)=>a+x.count,0),cap=b.reduce((a,x)=>a+x.capacity,0);
  const rows=[['Tổng đàn đang nuôi',M.num(f.ducks)+' con'],['Số lứa đang nuôi',M.num(f.flocks)],['Số chuồng',M.num(b.length)],['Đã phân bổ / sức chứa',M.num(used)+' / '+M.num(cap)+' con'],['Vịt chưa phân bổ',used<=f.ducks?M.num(f.ducks-used)+' con':'Cần đối chiếu số liệu']];
  const detail=b.filter(x=>x.count*100>=cfg.cap*x.capacity).map(x=>x.name+': '+x.count+'/'+x.capacity+' con ('+(100*x.count/x.capacity).toFixed(1)+'%) — đạt hoặc vượt ngưỡng cảnh báo sức chứa.');
  try{
   const snapshot=await readIotSnapshot(p);
   const fresh=freshIotRows(snapshot,cfg);
   if(fresh.length){for(const r of fresh.slice(0,3)){rows.push(['IoT '+String(r.MaThietBi)+' · '+String(r.TenChuong),Number(r.NhietDo)+' °C / '+Number(r.DoAm)+'%']);detail.push('Thời điểm đo '+String(r.MaThietBi)+': '+M.time(R.readingAge(r,cfg,snapshot.now).time)+'.');}}
   else detail.push('IoT: chưa có số đo gần đây được xác nhận; không coi dữ liệu cũ là trực tuyến.');
  }catch{detail.push('IoT: chưa đọc được số liệu hiện tại.');}
  return deliver(email,{key:'welcome:'+R.vnDay(now),topic:'welcome',subject:'Báo cáo hiện trạng trang trại',text:'Xin chào '+name+'! Đăng ký nhận cảnh báo đã được xác minh. Đây là báo cáo hiện trạng tại thời điểm đăng ký.',rows,detail});
 }
 app.post(prefix+'/confirm',requireWriteAuth,wrap(async(req,res)=>{
  requireEnabled();const id=req.body?.requestId,code=req.body?.code;
  if(typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id)||typeof code!=='string'||!/^\d{6}$/.test(code))throw R.fail('Mã xác nhận không đúng.');
  const result=await txRun(async tx=>{
   const q=await new sql.Request(tx).input('id',sql.Char(32),id).query(`SELECT *,CASE WHEN HetHanUTC>SYSUTCDATETIME() THEN 1 ELSE 0 END AS ValidTime FROM dbo.DangKyCanhBaoEmail WITH(UPDLOCK,HOLDLOCK) WHERE MaYeuCau=@id;`);
   const old=q.recordset[0];if(q.recordset.length!==1||!old.ValidTime||old.SoLanThu>=5||!old.CauHinhCho)return {ok:false};
   const email=R.emailValue(old.Email);
   if(!R.sameHash(old.MaXacMinhHash,R.otpHash(cfg.secret,id,code))){await reqTx(tx,email).query('UPDATE dbo.DangKyCanhBaoEmail SET SoLanThu=SoLanThu+1,CapNhatUTC=SYSUTCDATETIME() WHERE Email=@email;');return {ok:false};}
   const pending=JSON.parse(old.CauHinhCho),active=pending.action==='enable';
   if(active&&!R.permitted(cfg,email,pending.settings))throw R.fail('Quyền đăng ký đã hết hạn.',403);
   if(active)R.settings(pending.settings,cfg.topics);
   await reqTx(tx,email).input('cfg',sql.NVarChar(2000),active?JSON.stringify(pending.settings):null).input('active',sql.Bit,active).query(`UPDATE dbo.DangKyCanhBaoEmail SET CauHinh=@cfg,DangHoatDong=@active,XacMinhUTC=SYSUTCDATETIME(),CauHinhCho=NULL,MaYeuCau=NULL,MaXacMinhHash=NULL,HetHanUTC=NULL,SoLanThu=0,CapNhatUTC=SYSUTCDATETIME() WHERE Email=@email;`);
   return {ok:true,email,active,name:pending.settings?.recipientName};
  });
  if(!result.ok)throw R.fail('Mã sai, đã hết hạn hoặc vượt số lần thử.');
  let welcomeState=null;
  if(result.active){try{welcomeState=await welcome(result.email,result.name);}catch(e){welcomeState='failed';console.error('[email-alert] welcome failed',String(e.code||e.number||'UNKNOWN').slice(0,50));}}
  res.json({active:result.active,welcome:welcomeState,message:result.active?'Đã xác minh và đăng ký nhận cảnh báo. '+(welcomeState==='accepted'?'Đã gửi báo cáo hiện trạng.':welcomeState==='skipped'?'Báo cáo đã được xử lý hôm nay.':'Chưa gửi được báo cáo hiện trạng; đăng ký vẫn có hiệu lực.'):'Đã ngừng nhận cảnh báo.'});
 }));
 async function scan(){
  requireEnabled();if(scanning)return {busy:true};scanning=true;
  try{
   const p=await checkedPool(),subs=(await p.request().query('SELECT Email,CauHinh FROM dbo.DangKyCanhBaoEmail WHERE DangHoatDong=1 AND XacMinhUTC IS NOT NULL')).recordset;
   if(!subs.length)return {active:false,detected:0,accepted:0,skipped:0,failed:0};
   const now=new Date();let alerts=[];
   // Query only selected topics, do not expose recipient addresses.
   const prefs=subs.flatMap(s=>{try{const pref=JSON.parse(s.CauHinh);if(!pref.consent||!R.permitted(cfg,String(s.Email).toLowerCase(),pref))return [];return [{email:R.emailValue(s.Email),topics:pref.topics.filter(t=>cfg.topics.includes(t))}]}catch{return []}});
   if(prefs.some(s=>s.topics.includes('capacity')))alerts.push(...R.capacityAlerts((await p.request().query(barnSQL)).recordset,cfg.cap,now));
   if(cfg.environment&&prefs.some(s=>s.topics.includes('environment'))){const snapshot=await readIotSnapshot(p);alerts.push(...R.environmentAlerts(snapshot.rows,cfg,snapshot.now));}
   const result={active:true,detected:alerts.length,accepted:0,skipped:0,failed:0};let claims=0;
   // Per-recipient per-event/per-day uniqueness in SQL. Limit actual claims per scan.
   for(const a of alerts)for(const sub of prefs){
    if(claims>=5||!sub.topics.includes(a.topic))continue;
    const state=await deliver(sub.email,a);result[state]++;if(state!=='skipped')claims++;
   }
   return result;
  }finally{scanning=false;}
 }
 app.post(prefix+'/scan-test',requireWriteAuth,wrap(async(req,res)=>{if(!cfg||!test())throw R.fail('Chỉ dùng trên TEST.',403);res.json(await scan());}));
 // Optional safe simulation uses own configured sender only, never writes IoT or farm data.
 app.post(prefix+'/simulate-iot-test',requireWriteAuth,wrap(async(req,res)=>{
  if(!cfg||!test()||!cfg.demo||!cfg.environment)throw R.fail('Chỉ dùng trong TEST trình diễn có ngưỡng IoT.',403);
  const t=cfg.environment.tempMax+1,h=(cfg.environment.rhMin+cfg.environment.rhMax)/2,now=new Date();
  const row={MaChuong:1,MaThietBi:'SIMULATION_TEST',TenChuong:'Mô phỏng',NhietDo:t,DoAm:h,ThoiGianDo:new Date(now.getTime()+(cfg.iotClock==='VN'?7*3600000:0))};
  const a=R.environmentAlerts([row],cfg,now)[0];if(!a)throw R.fail('Không tạo được tình huống mô phỏng.');
  a.key='simulation-iot:'+R.vnDay(now);a.subject='MÔ PHỎNG — '+a.subject;a.text='Dữ liệu mô phỏng dành cho kiểm thử, không phải số đo thiết bị thật.';
  res.json({simulation:true,result:await deliver(cfg.email,a)});
 }));
 let timer=null,first=null;
 if(cfg?.worker){const tick=()=>scan().catch(e=>console.error('[email-alert] scan deferred',String(e.code||e.number||e.httpStatus||'UNKNOWN').slice(0,50)));timer=setInterval(tick,cfg.interval);timer.unref?.();first=setTimeout(tick,5000);first.unref?.();}
 return {stop(){if(timer)clearInterval(timer);if(first)clearTimeout(first);},scan};
};
module.exports.config=config;
module.exports.iotSnapshot=iotSnapshot;
module.exports.readIotSnapshot=readIotSnapshot;
module.exports.freshIotRows=freshIotRows;

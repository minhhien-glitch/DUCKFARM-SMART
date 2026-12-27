/*
 * Express + mssql integration. Inject the EXISTING pool and verified write-auth middleware.
 * Public GET mirrors existing guest-readable DanVit/ChuongTrai; every write is authenticated.
 */
'use strict';
const crypto=require('node:crypto');
const R=require('./phanbo-rules');
module.exports=function mountPhanBoRoutes(app,{sql,getPool,requireWriteAuth}){
 if(!app||!sql||typeof getPool!=='function'||typeof requireWriteAuth!=='function')throw Error('Cần app, mssql, getPool và middleware xác thực ghi dữ liệu hiện tại.');
 const prefix='/api/phanboluanuoi';
 const fail=(message,status=400)=>Object.assign(Error(message),{httpStatus:status});
 function sendError(res,err){const status=err.httpStatus||([1205,1222].includes(err.number)?409:err.number>=51000&&err.number<51100?409:500);if(status===500)console.error('phanboluanuoi:',err);res.status(status).json({message:status===500?'Không thể xử lý phân bổ. Kiểm tra server và dữ liệu SQL.':err.message});}
 const wrap=fn=>async(req,res)=>{try{await fn(req,res);}catch(err){sendError(res,err);}};
 async function transaction(write,fn){
  const pool=await getPool(),tx=new sql.Transaction(pool);
  try{await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);const result=await fn(tx);await tx.commit();return result;}
  catch(e){try{await tx.rollback();}catch{}throw e;}
 }
 // Take consistent snapshots under one SQL transaction. Exclusive table locks for writes
 // also serialize this endpoint with pre-existing legacy SQL writers. Suitable for small demo farms.
 async function snapshot(tx,write){
  const lock=write?'TABLOCKX,HOLDLOCK':'TABLOCK,HOLDLOCK';
  const q=await new sql.Request(tx).query(`
  SELECT MaDan,TenDan,GiongVit,SoLuong,NgayNhap,Tuoi,TrangThai,GhiChu,MaChuong
    FROM dbo.DanVit WITH (${lock}) ORDER BY MaDan;
  SELECT MaChuong,TenChuong,MaSoChuong,SucChua,DienTich,ViTri,TrangThai,GhiChu
    FROM dbo.ChuongTrai WITH (${lock}) ORDER BY MaChuong;
  SELECT MaDan,MaChuong,SoLuong FROM dbo.PhanBoDanVit WITH (${lock}) ORDER BY MaDan,MaChuong;`);
  const [flocks,barns,allocations]=q.recordsets;
  const revision=crypto.createHash('sha256').update(JSON.stringify([flocks,barns,allocations])).digest('hex');
  return {schema:1,revision,flocks,barns,allocations};
 }
 function map(s){try{const flocks=R.dfMapFlocks(s.flocks,s.allocations);return {flocks,barns:R.dfMapBarns(s.barns,flocks)};}catch(e){throw fail(e.message,409);}}
 function checkRevision(s,body){if(typeof body?.revision!=='string'||body.revision!==s.revision)throw fail('Dữ liệu đã thay đổi. Tải lại trước khi lưu.',409);}
 app.get(prefix,wrap(async(req,res)=>{const s=await transaction(false,tx=>snapshot(tx,false));map(s);res.set('Cache-Control','no-store').json(s);}));
 // All requested allocations for ONE barn commit or roll back together. No DanVit.SoLuong write.
 app.put(prefix+'/:barnId',requireWriteAuth,wrap(async(req,res)=>{
  if(!R.dfPositiveId(req.params.barnId)||!Array.isArray(req.body?.changes)||!req.body.changes.length||req.body.changes.length>500)throw fail('Yêu cầu phân bổ không hợp lệ.');
  const id=Number(req.params.barnId);
  const result=await transaction(true,async tx=>{
   const s=await snapshot(tx,true);checkRevision(s,req.body);const {flocks,barns}=map(s);
   let final;try{final=R.dfPlan(flocks,barns,id,req.body.changes);}catch(e){throw fail(e.message,409);}
   // Decreases first; existing overloaded barns can be repaired in a single transaction.
   const changes=req.body.changes.map(c=>({id:Number(c.id),count:Number(c.count),old:R.dfAt(flocks.find(f=>f.id===Number(c.id)),id)})).filter(c=>c.old!==c.count).sort((a,b)=>(a.count-a.old)-(b.count-b.old));
   for(const c of changes){
    const rq=new sql.Request(tx).input('MaDan',sql.Int,c.id).input('MaChuong',sql.Int,id).input('SoLuong',sql.Int,c.count).input('Truoc',sql.Int,c.old);
    await rq.query(`
       IF @SoLuong=0 DELETE FROM dbo.PhanBoDanVit WHERE MaDan=@MaDan AND MaChuong=@MaChuong;
       ELSE IF EXISTS (SELECT 1 FROM dbo.PhanBoDanVit WHERE MaDan=@MaDan AND MaChuong=@MaChuong)
         UPDATE dbo.PhanBoDanVit SET SoLuong=@SoLuong WHERE MaDan=@MaDan AND MaChuong=@MaChuong;
       ELSE INSERT dbo.PhanBoDanVit(MaDan,MaChuong,SoLuong) VALUES(@MaDan,@MaChuong,@SoLuong);
       INSERT dbo.NhatKyPhanBoDanVit(MaDan,MaChuong,SoLuongTruoc,SoLuongSau) VALUES(@MaDan,@MaChuong,@Truoc,@SoLuong);`);
   }
   const updated=await snapshot(tx,true);const actual=map(updated);
   if(actual.flocks.some(f=>R.dfAt(f,id)!==R.dfAt(final.find(x=>x.id===f.id),id)))throw fail('Kết quả SQL không khớp kế hoạch. Đã hủy giao dịch.',409);
   return {message:'Đã lưu phân bổ.',revision:updated.revision,changed:changes.length};
  });res.json(result);
 }));
 // Maintain total flock and profile separately; no legacy single-barn assignment.
 function profile(body){
  const f=body?.flock||{},name=String(f.TenDan??'').trim(),breed=String(f.GiongVit??'').trim(),status=R.dfStatus(f.TrangThai),date=String(f.NgayNhap??''),now=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  if(!name||name.length>200||!breed||breed.length>100||!R.dfCount(f.SoLuong)||!R.dfCount(f.Tuoi)||!['Đang nuôi','Sắp xuất bán','Đã hoàn thành'].includes(status)||!/^\d{4}-\d{2}-\d{2}$/.test(date)||date>now||!Number.isFinite(Date.parse(date))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||String(f.GhiChu??'').length>1000)throw fail('Thông tin hồ sơ không hợp lệ.');
  return {name,breed,status,rawStatus:String(f.TrangThai),count:Number(f.SoLuong),age:Number(f.Tuoi),date,note:String(f.GhiChu??'')};
 }
 async function saveProfile(req,res,editing){
  if(editing&&!R.dfPositiveId(req.params.id))throw fail('Mã lứa không hợp lệ.');
  const p=profile(req.body),id=editing?Number(req.params.id):null;
  const saved=await transaction(true,async tx=>{
   const s=await snapshot(tx,true);checkRevision(s,req.body);const {flocks}=map(s),old=flocks.find(f=>f.id===id);
   if(editing&&!old)throw fail('Lứa không tồn tại.',404);
   if(flocks.some(f=>f.id!==id&&R.dfKey(f.name)===R.dfKey(p.name)))throw fail('Tên lứa đã tồn tại.',409);
   if(old){
    if(!R.dfActive(old)&&R.dfActive(p))throw fail('Không mở lại lứa đã hoàn thành bằng thao tác sửa thông thường.',409);
    if(R.dfActive(p)&&p.count<R.dfAssigned(old))throw fail('Tổng đàn thấp hơn số đã phân bổ. Hãy gỡ đúng số con trước.',409);
    if(old.allocations.length&&R.dfKey(p.breed)!==R.dfKey(old.breed))throw fail('Không đổi giống khi còn phân bổ hoặc lịch sử chuồng.',409);
   }
   const rawStatus=old&&R.dfStatus(old.rawStatus)===p.status?old.rawStatus:p.status;
   const r=new sql.Request(tx).input('TenDan',sql.NVarChar(200),p.name).input('GiongVit',sql.NVarChar(100),p.breed).input('SoLuong',sql.Int,p.count).input('NgayNhap',sql.Date,new Date(p.date+'T00:00:00Z')).input('Tuoi',sql.Int,p.age).input('TrangThai',sql.NVarChar(50),rawStatus).input('GhiChu',sql.NVarChar(1000),p.note);
   if(old){r.input('MaDan',sql.Int,id);await r.query(`UPDATE dbo.DanVit SET TenDan=@TenDan,GiongVit=@GiongVit,SoLuong=@SoLuong,NgayNhap=@NgayNhap,Tuoi=@Tuoi,TrangThai=@TrangThai,GhiChu=@GhiChu WHERE MaDan=@MaDan`);return id;}
   const q=await r.query(`DECLARE @New TABLE(MaDan int); INSERT dbo.DanVit(TenDan,GiongVit,SoLuong,NgayNhap,Tuoi,TrangThai,GhiChu,MaChuong) OUTPUT INSERTED.MaDan INTO @New VALUES(@TenDan,@GiongVit,@SoLuong,@NgayNhap,@Tuoi,@TrangThai,@GhiChu,NULL); SELECT MaDan FROM @New;`);return q.recordset[0].MaDan;
  });res.status(editing?200:201).json({message:'Đã lưu hồ sơ lứa.',MaDan:saved});
 }
 app.post(prefix+'/hosodan',requireWriteAuth,wrap((req,res)=>saveProfile(req,res,false)));
 app.put(prefix+'/hosodan/:id',requireWriteAuth,wrap((req,res)=>saveProfile(req,res,true)));
};

'use strict';
// Apply only to a compatible local DUCKFARM SMART backend. No DB or network access.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');
const args=process.argv.slice(2),apply=args.includes('--apply');
const dirArg=args.find(x=>!x.startsWith('--')),root=path.resolve(dirArg||process.cwd());
if(args.some(x=>x.startsWith('--')&&!['--check','--apply'].includes(x))||args.includes('--check')&&apply){
 console.error('Dùng: node 02_patch_backend.js --check [thu_muc_backend] hoặc --apply [thu_muc_backend]');process.exit(1);
}
const srcPath=path.join(root,'server.js'),dbPath=path.join(root,'db.js');
const M='// DUCKFARM_MULTI_BARN_MOUNT_V1',D='// DUCKFARM_MULTI_BARN_POOL_V1',G='// DUCKFARM_MULTI_BARN_LEGACY_WRITE_GUARD_V1';
function fail(msg){throw Error(msg);}
function once(s,needle,repl,label){
 if(s.split(needle).length!==2)fail('Không khớp duy nhất '+label+'. Dừng, không sửa tệp. Gửi server.js/db.js hiện tại để đối chiếu.');
 return s.replace(needle,repl);
}
function normalized(raw){return raw.replace(/\r\n/g,'\n');}
function oldNewline(next,raw){return raw.includes('\r\n')?next.replace(/\n/g,'\r\n'):next;}
function safeParse(s,name){new vm.Script(s,{filename:name});}
function patchDml(s,header,table,id,op){
 const i=s.indexOf(header);
 if(i<0||s.indexOf(header,i+header.length)>=0)fail('Không tìm thấy route duy nhất: '+header);
 const start=s.indexOf('const cauLenh = `',i);
 const next=s.indexOf('\napp.',i+header.length);
 if(start<0||(next>=0&&start>next))fail('Không tìm được câu SQL cần đổi: '+header);
 const qstart=start+'const cauLenh = `'.length,end=s.indexOf('`;',qstart);
 if(end<0||(next>=0&&end>next))fail('Không tìm được cuối câu SQL: '+header);
 const raw=s.slice(qstart,end),which=op==='DELETE'?'DELETED':'INSERTED';
 if(!new RegExp('\\b'+op+(op==='INSERT'?' INTO':op==='DELETE'?' FROM':'')+'\\s+dbo\\.'+table+'\\b','i').test(raw))fail('Tên bảng/SQL không khớp '+header);
 const output='OUTPUT '+which+'.'+id;
 if(raw.split(output).length!==2||raw.includes('INTO @DFChanged'))fail('OUTPUT không khớp '+header);
 const body=raw.replace(output,output+' INTO @DFChanged').trimEnd();
 const replacement='\n        DECLARE @DFChanged TABLE ('+id+' INT);'+body+';\n        SELECT '+id+' FROM @DFChanged;\n    ';
 return s.slice(0,qstart)+replacement+s.slice(end);
}
try{
 for(const n of ['server.js','db.js','phanbo-routes.js','phanbo-rules.js'])if(!fs.statSync(path.join(root,n),{throwIfNoEntry:false})?.isFile())fail('Thiếu '+n+' trong '+root);
 const rawServer=fs.readFileSync(srcPath,'utf8'),rawDb=fs.readFileSync(dbPath,'utf8');
 let server=normalized(rawServer),db=normalized(rawDb);
 if(server.includes(M)||db.includes(D)||server.includes(G)){
  if(!server.includes(M)||!server.includes(G)||!db.includes(D))fail('Phát hiện bản vá dở dang. Dừng, không sửa.');
  if(!server.includes('mountPhanBoRoutes(app,')||!db.includes('  getPool,')||!server.includes('INTO @DFChanged'))fail('Bản vá cũ chưa đủ. Dừng, không sửa.');
  safeParse(server,'server.js');safeParse(db,'db.js');
  console.log('Đã cài bản vá. Không sửa lại.');process.exit(0);
 }
 // Confirm the exact existing connection and auth architecture.
 if(!db.includes('function getPool()')||!db.includes('const sql = require("mssql");')||!server.includes('function xacThucDemo(req, res, next)'))fail('Backend khác cấu trúc bản lưu ngày 23/12. Dừng, không sửa.');
 db=once(db,'module.exports = {\n  truyVan,\n  truyVanThamSo,\n  ketNoiSQL,\n};',
  D+'\nmodule.exports = {\n  truyVan,\n  truyVanThamSo,\n  ketNoiSQL,\n  getPool,\n};','exports db.js');
 server=once(server,'const { truyVan, truyVanThamSo, ketNoiSQL } = require("./db");',
  'const { truyVan, truyVanThamSo, ketNoiSQL, getPool } = require("./db");\nconst allocationSql = require("mssql");\nconst mountPhanBoRoutes = require("./phanbo-routes");','import db.js');
 // SQL Server triggers on the affected tables can reject OUTPUT without INTO.
 const affected=[
  ['app.post("/api/chuongtrai",','ChuongTrai','MaChuong','INSERT'],
  ['app.put("/api/chuongtrai/:id",','ChuongTrai','MaChuong','UPDATE'],
  ['app.delete("/api/chuongtrai/:id",','ChuongTrai','MaChuong','DELETE'],
  ['app.post("/api/danvit",','DanVit','MaDan','INSERT'],
  ['app.put("/api/danvit/:id",','DanVit','MaDan','UPDATE'],
  ['app.delete("/api/danvit/:id",','DanVit','MaDan','DELETE']
 ];
 for(const r of affected)server=patchDml(server,...r);
 // Retain legacy reads/deletes (FKs still prevent deletion of allocated lots).
 // Prevent old one-barn create/edit endpoints from bypassing new allocation rules.
 server=once(server,'app.post("/api/danvit",',G+'\napp.use("/api/danvit", (req, res, next) => {\n  if (["POST", "PUT", "PATCH"].includes(req.method)) {\n    return res.status(409).json({ message: "Can dung API ho so lua nuoi moi /api/phanboluanuoi/hosodan." });\n  }\n  next();\n});\n\napp.post("/api/danvit",','legacy POST DanVit');
 server=once(server,'app.listen(PORT, () => {',M+'\nmountPhanBoRoutes(app, {\n  sql: allocationSql,\n  getPool,\n  requireWriteAuth: xacThucDemo,\n});\n\napp.listen(PORT, () => {','app.listen');
 safeParse(server,'server.js');safeParse(db,'db.js');
 for(const n of ['phanbo-routes.js','phanbo-rules.js'])safeParse(fs.readFileSync(path.join(root,n),'utf8'),n);
 console.log('PASS: cấu trúc db.js/server.js khớp, 6 câu SQL được điều chỉnh, cú pháp JS hợp lệ.');
 if(!apply){console.log('Chế độ CHECK: chưa sửa bất kỳ file nào. Dùng --apply khi backend local đang dừng và đã có bản sao DB thử.');process.exit(0);}
 const backup=path.join(os.homedir(),'DuckFarmSmart-backups',new Date().toISOString().replace(/[:.]/g,'-')+'-'+process.pid);
 fs.mkdirSync(backup,{recursive:true});
 fs.writeFileSync(path.join(backup,'server.js'),rawServer,{flag:'wx'});
 fs.writeFileSync(path.join(backup,'db.js'),rawDb,{flag:'wx'});
 const serverTemp=srcPath+'.dfpatch-'+process.pid+'.tmp',dbTemp=dbPath+'.dfpatch-'+process.pid+'.tmp';
 try{
  fs.writeFileSync(serverTemp,oldNewline(server,rawServer),{flag:'wx'});
  fs.writeFileSync(dbTemp,oldNewline(db,rawDb),{flag:'wx'});
  fs.renameSync(serverTemp,srcPath);fs.renameSync(dbTemp,dbPath);
 }catch(err){
  // Restore both originals from the in-memory, pre-checked copies on failure.
  try{fs.writeFileSync(srcPath,rawServer);fs.writeFileSync(dbPath,rawDb);}catch(restoreErr){console.error('Không khôi phục tự động được:',restoreErr.message,'Bản sao:',backup);}
  for(const f of [serverTemp,dbTemp])try{fs.unlinkSync(f);}catch{}
  throw err;
 }
 console.log('Đã vá server.js và db.js tại:',root);
 console.log('Bản sao mã gốc (ngoài repo, không chứa .env):',backup);
 console.log('Chưa chạy migration, chưa kết nối DB, chưa khởi động backend. Chỉ dùng DB thử nghiệm cho đến khi kiểm thử xong.');
}catch(err){console.error('DỪNG:',err.message);process.exitCode=1;}

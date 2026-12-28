'use strict';
// No DB access, network request or PM2 restart. Only a checked backend source patch.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');
const args=process.argv.slice(2),apply=args.includes('--apply');
const root=path.resolve(args.find(x=>!x.startsWith('--'))||process.cwd());
const marker='// DUCKFARM_ALERT_MOUNT_V1';
const anchor='app.listen(PORT, () => {';
try {
  if(args.some(x=>x.startsWith('--')&&!['--check','--apply'].includes(x))||args.includes('--check')&&apply)throw Error('Dùng --check hoặc --apply [thư mục backend].');
  for(const f of ['server.js','db.js','phanbo-rules.js','email-alert-rules.js','email-alert-routes.js','email-alert-mail.js'])if(!fs.statSync(path.join(root,f),{throwIfNoEntry:false})?.isFile())throw Error('Thiếu '+f+' tại '+root);
  const filename=path.join(root,'server.js'),raw=fs.readFileSync(filename,'utf8'),s=raw.replace(/\r\n/g,'\n');
  const db=fs.readFileSync(path.join(root,'db.js'),'utf8');
  if(!s.includes('mountPhanBoRoutes(app,')||!s.includes('requireWriteAuth: xacThucDemo')||!s.includes('const allocationSql = require("mssql");')||!db.includes('getPool'))throw Error('Không nhận ra backend đã phân bổ lứa. Dừng, chưa sửa.');
  for(const f of ['server.js','db.js','phanbo-rules.js','email-alert-rules.js','email-alert-routes.js','email-alert-mail.js'])new vm.Script(fs.readFileSync(path.join(root,f),'utf8'),{filename:f});
  if(s.includes(marker)){
    if(!s.includes('mountEmailAlerts(app,')||!s.includes('require("./email-alert-routes")'))throw Error('Bản vá dở dang, dừng.');
    console.log('Bản vá email đã có. Không sửa lại.');process.exit(0);
  }
  if(s.includes('email-alert-routes')||s.split(anchor).length!==2)throw Error('Điểm ghép app.listen không duy nhất. Dừng, chưa sửa.');
  const block=marker+'\nconst mountEmailAlerts = require("./email-alert-routes");\nmountEmailAlerts(app, { sql: allocationSql, getPool, requireWriteAuth: xacThucDemo });\n\n';
  const next=s.replace(anchor,block+anchor);
  new vm.Script(next,{filename:'server.js'});
  for(const f of ['db.js','phanbo-rules.js','email-alert-rules.js','email-alert-routes.js','email-alert-mail.js'])new vm.Script(fs.readFileSync(path.join(root,f),'utf8'),{filename:f});
  console.log('PASS: tương thích cấu trúc và cú pháp backend.');
  if(!apply){console.log('CHECK: chưa sửa file.');process.exit(0);}
  const backup=fs.mkdtempSync(path.join(os.tmpdir(),'DuckFarm-email-backup-'));
  fs.chmodSync(backup,0o700);
  fs.copyFileSync(filename,path.join(backup,'server.js'));
  const patched=raw.includes('\r\n')?next.replace(/\n/g,'\r\n'):next;
  fs.writeFileSync(filename,patched);
  console.log('APPLY: đã thêm điểm ghép API; backup server.js: '+backup);
  console.log('Chưa kết nối DB, chưa khởi động backend; chức năng mặc định tắt.');
}catch(e){console.error('STOP:',e.message);process.exitCode=1;}

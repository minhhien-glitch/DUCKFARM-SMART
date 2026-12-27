/* Shared validation: SQL SoLuong is the total living flock, not the barn allocation. */
const dfKey=v=>String(v??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/đ/gi,'d').trim().toLowerCase().replace(/\s+/g,' ');
function dfStatus(v){const s=dfKey(v);if(['dang nuoi','dang hoat dong'].includes(s))return 'Đang nuôi';if(['sap xuat ban','sap ban'].includes(s))return 'Sắp xuất bán';if(/^(da hoan thanh|hoan thanh|da xuat ban|da ban|da xuat|xuat ban xong|ket thuc|da ket thuc|ngung nuoi)$/.test(s))return 'Đã hoàn thành';return String(v??'').trim()||'Chưa rõ trạng thái';}
const dfActive=f=>dfStatus(f.status)!=='Đã hoàn thành';
const dfKnownActive=f=>['Đang nuôi','Sắp xuất bán'].includes(dfStatus(f.status));
const dfId=v=>v===null||v===undefined||v===''?null:Number(v);
const dfCount=v=>v!==null&&v!==undefined&&v!==''&&!(typeof v==='string'&&!v.trim())&&['string','number'].includes(typeof v)&&Number.isSafeInteger(Number(v))&&Number(v)>=0&&Number(v)<=2147483647;
const dfPositiveId=v=>dfCount(v)&&Number(v)>0;
const dfAssigned=f=>f.allocations.reduce((n,a)=>n+a.count,0);
const dfAt=(f,id)=>f.allocations.find(a=>a.barnId===Number(id))?.count||0;
const dfFree=f=>dfActive(f)?f.count-dfAssigned(f):0;
function dfBarnRows(flocks,id){return flocks.filter(f=>dfAt(f,id)>0||(!dfActive(f)&&f.allocations.length===0&&f.barnId===Number(id))).map(f=>({...f,totalCount:f.count,count:dfAt(f,id)||(!dfActive(f)?f.count:0),unassigned:dfFree(f)}));}
function dfBarnTotal(flocks,id){return flocks.filter(dfActive).reduce((n,f)=>n+dfAt(f,id),0);}
function dfMapFlocks(rows,allocations=null){
 const ids=new Set(),by=new Map(),pairs=new Set();
 if(!Array.isArray(rows)||allocations!==null&&!Array.isArray(allocations))throw Error('Dữ liệu phân bổ không hợp lệ.');
 for(const d of rows){const id=Number(d.MaDan),barnId=dfId(d.MaChuong);if(!dfPositiveId(id)||ids.has(id)||!dfCount(d.SoLuong)||(barnId!==null&&!dfPositiveId(barnId)))throw Error('Mã lứa hoặc số lượng từ SQL không hợp lệ.');ids.add(id);by.set(id,{id,name:d.TenDan||'',breed:d.GiongVit||'',count:Number(d.SoLuong),date:String(d.NgayNhap||'').slice(0,10),age:Number(d.Tuoi)||0,status:dfStatus(d.TrangThai),rawStatus:d.TrangThai||'',note:d.GhiChu||'',barnId,allocations:[]});}
 if(allocations===null){for(const f of by.values())if(f.barnId!==null&&f.count>0)f.allocations.push({barnId:f.barnId,count:f.count});}
 else for(const a of allocations){const id=Number(a.MaDan),bid=Number(a.MaChuong),key=id+':'+bid;if(!by.has(id)||!dfPositiveId(bid)||!dfCount(a.SoLuong)||Number(a.SoLuong)===0||pairs.has(key))throw Error('SQL có phân bổ sai hoặc trùng.');pairs.add(key);by.get(id).allocations.push({barnId:bid,count:Number(a.SoLuong)});}
 for(const f of by.values()){f.allocations.sort((a,b)=>a.barnId-b.barnId);if(dfActive(f)&&dfAssigned(f)>f.count)throw Error('Lứa '+f.name+' đã phân bổ vượt tổng đàn. Cần đối chiếu SQL.');}
 return [...by.values()];
}
function dfMapBarns(rows,flocks){
 const ids=new Set(),barns=rows.map(d=>{const id=Number(d.MaChuong);if(!dfPositiveId(id)||ids.has(id))throw Error('Mã chuồng không hợp lệ hoặc trùng.');ids.add(id);
 const note=String(d.GhiChu||''),match=note.match(/gi[oố]ng\s+chuy[eê]n\s+nu[oô]i\s*:\s*([^\r\n]+)/i),linked=dfBarnRows(flocks,id),breeds=[...new Map(linked.filter(f=>f.breed.trim()).map(f=>[dfKey(f.breed),f.breed])).values()];
 const breed=String(d.GiongVit||d.GiongChuyenNuoi||match?.[1]||(breeds.length===1?breeds[0]:'')).trim();
 return {id,name:d.TenChuong||'',code:d.MaSoChuong||'',capacity:dfCount(d.SucChua)?Number(d.SucChua):0,area:Number(d.DienTich)||0,location:d.ViTri||'',status:d.TrangThai||'',note,breed:breed||'Chưa xác định giống',breedKnown:!!breed};});
 for(const f of flocks)for(const a of f.allocations)if(!ids.has(a.barnId))throw Error('Có phân bổ trỏ đến chuồng không tồn tại.');
 return barns;
}
function dfBarnUsable(b){return !!b&&!/ngung|bao tri|dong cua|khong hoat dong|nghi hoat dong/.test(dfKey(b.status));}
function dfFitsBreed(f,b,flocks){const k=dfKey(f.breed);return !!k&&!!b&&(!b.breedKnown||dfKey(b.breed)===k)&&!flocks.some(x=>x.id!==f.id&&dfAt(x,b.id)>0&&dfActive(x)&&dfKey(x.breed)!==k);}
function dfPlan(before,barns,targetId,changes){
 const barn=barns.find(b=>b.id===Number(targetId));if(!barn||!dfCount(barn.capacity)||barn.capacity<=0)throw Error('Chuồng chưa có sức chứa hợp lệ.');
 const result=before.map(f=>({...f,allocations:f.allocations.map(a=>({...a}))})),seen=new Set();let increase=false;
 if(!Array.isArray(changes)||changes.length>500)throw Error('Danh sách điều chỉnh không hợp lệ.');
 for(const c of changes){
  if(!dfPositiveId(c.id)||seen.has(Number(c.id))||!dfCount(c.count))throw Error('Số lượng phải là số nguyên không âm; không chọn trùng lứa.');
  const id=Number(c.id),count=Number(c.count);seen.add(id);
  const f=result.find(x=>x.id===id);if(!f||!dfKnownActive(f))throw Error('Lứa đã kết thúc, không tồn tại hoặc chưa rõ trạng thái.');
  const old=dfAt(f,barn.id),other=dfAssigned(f)-old;
  if(count>f.count-other)throw Error(f.name+': chỉ có thể phân bổ tối đa '+(f.count-other)+' con vào chuồng này (đã phân bổ '+other+' con ở chuồng khác).');
  if(count>old){increase=true;if(!dfBarnUsable(barn))throw Error('Chuồng đang ngừng hoạt động hoặc bảo trì.');}
  f.allocations=f.allocations.filter(a=>a.barnId!==barn.id);
  if(count>0)f.allocations.push({barnId:barn.id,count});f.allocations.sort((a,b)=>a.barnId-b.barnId);
 }
 const total=dfBarnTotal(result,barn.id);if(total>barn.capacity)throw Error(barn.name+': '+total+' / '+barn.capacity+' con — vượt sức chứa.');
 if(increase&&result.some(f=>dfActive(f)&&dfAt(f,barn.id)>0&&!dfFitsBreed(f,barn,result)))throw Error('Có lứa khác giống chuyên nuôi hoặc khác giống trong chuồng.');
 return result;
}
function dfPayload(f){return {TenDan:f.name,GiongVit:f.breed,SoLuong:f.count,NgayNhap:f.date,Tuoi:f.age,TrangThai:f.rawStatus&&dfStatus(f.rawStatus)===f.status?f.rawStatus:f.status,GhiChu:f.note||'',MaChuong:null};}
if(typeof module!=='undefined'&&module.exports)module.exports={dfKey,dfStatus,dfActive,dfKnownActive,dfId,dfCount,dfPositiveId,dfAssigned,dfAt,dfFree,dfBarnRows,dfBarnTotal,dfMapFlocks,dfMapBarns,dfBarnUsable,dfFitsBreed,dfPlan,dfPayload};

'use strict';

// PostgreSQL administration screens. All writes are admin-only and sent through the CSRF-protected API.
function createPostgresAdminUiRouter({ express, requireStaff } = {}) {
  if (!express || typeof express.Router !== 'function' || typeof requireStaff !== 'function') {
    throw new TypeError('Express and staff authorization are required');
  }
  const router = express.Router();
  router.get('/admin/pg', requireStaff, (req, res) => {
    const isAdmin = req.user?.role === 'admin';
    const staffTabs = [['orders','الطلبات'],['sales','المبيعات'],['movements','حركات المخزون']];
    const adminTabs = [['products','المنتجات'],['categories','الفئات'],['suppliers','الموردون'],['purchases','المشتريات'],['customers','العملاء'],['expenses','المصاريف'],['summary','ملخص الأرباح'],['daily','المبيعات اليومية'],['top-products','أفضل المنتجات'],['by-category','المبيعات حسب الفئة']];
    const tabs = [...staffTabs, ...(isAdmin ? adminTabs : [])]
      .map(([id,label], index) => '<button type="button" data-view="' + id + '" aria-selected="' + (index === 0) + '">' + label + '</button>')
      .join('');
    res.status(200).type('html').send(`<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="csrf-token" content="${String(res.locals?.csrfToken || '').replace(/[&<>"]/g, '')}"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#080D0B"><title>إدارة PostgreSQL | AZA MARKET</title><link rel="stylesheet" href="/css/app.css">
<style>
body{background:#080d0b;color:#e8f0eb;font-family:Arial,sans-serif}.pg-wrap{max-width:1200px;margin:auto;padding:22px}.pg-head,.pg-tools,.pg-tabs{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}.pg-tabs{justify-content:flex-start;margin:20px 0}.pg-tabs button,.pg-tools button{background:#153d2b;color:#e8f0eb;border:1px solid #27784c;border-radius:9px;padding:10px 16px;cursor:pointer}.pg-tabs button[aria-selected=true]{background:#20a45b;color:#06140b}.pg-panel{background:#111a15;border:1px solid #263a2d;border-radius:14px;padding:16px;overflow:auto}table{width:100%;border-collapse:collapse;min-width:650px}th,td{padding:12px;border-bottom:1px solid #263a2d;text-align:right}th{color:#8fcea8}.pg-tools input{background:#080d0b;color:white;border:1px solid #405647;border-radius:8px;padding:10px;min-width:190px}.pg-status{color:#9bd8af;min-height:24px}.pg-back{color:#9bd8af}.pg-metric{display:inline-block;background:#153d2b;padding:12px 18px;border-radius:10px;margin:4px}
</style></head><body><div class="pg-wrap"><header class="pg-head"><div><div style="color:#36c879;font-weight:bold">AZA MARKET</div><h1>لوحة PostgreSQL</h1><p style="color:#9eafa4">إدارة PostgreSQL — عمليات الإضافة والتعديل تسجل في سجل التدقيق</p></div><a class="pg-back" href="/admin">العودة للوحة القديمة</a></header>
<nav class="pg-tabs" aria-label="أقسام الإدارة">${tabs}</nav><section class="pg-panel"><div class="pg-tools"><h2 id="pg-title">الطلبات</h2><div><input id="pg-search" type="search" placeholder="بحث بالاسم أو الحالة"><button id="pg-refresh" type="button">تحديث</button>${isAdmin ? '<button id="pg-create" type="button">إضافة جديد</button>' : ''} </div></div><p id="pg-status" class="pg-status" role="status" aria-live="polite"></p><div id="pg-metrics"></div><form id="pg-editor" hidden class="pg-panel" style="margin:14px 0"><h3 id="pg-editor-title">إضافة</h3><div id="pg-editor-fields" class="pg-tools" style="justify-content:flex-start"></div><p id="pg-editor-error" role="alert"></p><button type="submit">حفظ</button><button id="pg-editor-cancel" type="button">إلغاء</button></form><table><thead id="pg-headings"></thead><tbody id="pg-rows"></tbody></table></section></div>
<script>
(function(){
const views={
orders:{title:'الطلبات',url:'/admin/api/orders',headers:['رقم الطلب','العميل','الحالة','الإجمالي','التاريخ'],keys:['order_number','customer_name','status','total','created_at'],filter:'status'},
sales:{title:'المبيعات',url:'/admin/api/sales',headers:['رقم الوصل','الإجمالي','المدفوع','الباقي','الربح','الحالة','التاريخ'],keys:['receipt_number','total','paid','change_amount','gross_profit','status','created_at'],filter:'status'},
movements:{title:'حركات المخزون',url:'/admin/api/inventory/movements',headers:['المنتج','النوع','الكمية','المخزون بعد الحركة','التاريخ'],keys:['name_ar','type','quantity','stock_after','created_at']},
products:{title:'المنتجات',url:'/admin/api/products',headers:['المنتج','SKU','الباركود','سعر البيع','المخزون','الحالة'],keys:['name_ar','sku','barcode','selling_price','stock','active'],filter:'q'},
categories:{title:'الفئات',url:'/admin/api/categories',headers:['الفئة','الاسم الفرنسي','الحالة'],keys:['name_ar','name_fr','active']},
suppliers:{title:'الموردون',url:'/admin/api/suppliers',headers:['المورد','الهاتف','الرصيد','الحالة'],keys:['name','phone','balance','active']},
purchases:{title:'المشتريات',url:'/admin/api/purchases',headers:['المرجع','المورد','الإجمالي','المدفوع','الحالة','التاريخ'],keys:['reference','supplier_name','total','paid','status','created_at']},
customers:{title:'العملاء',url:'/admin/api/customers',headers:['العميل','البريد','الهاتف'],keys:['name','email','phone'],filter:'q'},
expenses:{title:'المصاريف',url:'/admin/api/expenses',headers:['الوصف','التصنيف','المبلغ','التاريخ'],keys:['title','category','amount','expense_date']},
summary:{title:'ملخص الأرباح',url:'/admin/api/reports/summary',metrics:true},
daily:{title:'المبيعات اليومية',url:'/admin/api/reports/daily',headers:['اليوم','المبيعات','الربح الإجمالي'],keys:['day','revenue','gross_profit']},
'top-products':{title:'أفضل المنتجات',url:'/admin/api/reports/top-products',headers:['المنتج','الكمية','المبيعات','التكلفة','الربح'],keys:['name_snapshot','quantity','revenue','cost','profit']},
'by-category':{title:'المبيعات حسب الفئة',url:'/admin/api/reports/categories',headers:['الفئة','الكمية','المبيعات','التكلفة','الربح'],keys:['name_ar','quantity','revenue','cost','profit']}
};
let current='orders',editingId=null,currentRows=[],editorOverride=null;
const createButton=document.getElementById('pg-create'),editor=document.getElementById('pg-editor'),editorFields=document.getElementById('pg-editor-fields'),editorTitle=document.getElementById('pg-editor-title'),editorError=document.getElementById('pg-editor-error');
const createViews={
products:{title:'إضافة منتج',url:'/admin/api/products',fields:[['sku','SKU','text',true],['name_ar','اسم المنتج بالعربية','text',true],['name_fr','الاسم بالفرنسية','text'],['barcode','الباركود','text'],['category_id','رقم الفئة','number'],['purchase_price','ثمن الشراء','number'],['selling_price','ثمن البيع','number',true],['unit','الوحدة (piece/kg/gram/liter/box)','text',true],['low_stock_threshold','حد التنبيه للمخزون','number']]},
categories:{title:'إضافة فئة',url:'/admin/api/categories',fields:[['name_ar','اسم الفئة بالعربية','text',true],['name_fr','الاسم بالفرنسية','text'],['slug','الرابط المختصر بالإنجليزية','text',true],['icon','الأيقونة','text'],['sort_order','الترتيب','number']]},
suppliers:{title:'إضافة مورد',url:'/admin/api/suppliers',fields:[['name','اسم المورد','text',true],['phone','الهاتف','tel'],['address','العنوان','text'],['notes','ملاحظات','text'],['active','الحالة (true أو false)','text']]},
purchases:{title:'تسجيل مشتريات',url:'/admin/api/purchases',fields:[['supplierId','رقم المورد','number',true],['reference','مرجع الفاتورة','text',true],['productId','رقم المنتج','number',true],['quantity','الكمية','number',true],['unitCost','ثمن الوحدة','number',true],['paid','المبلغ المؤدى','number'],['status','الحالة (draft أو received)','text',true]]},
expenses:{title:'إضافة مصروف',url:'/admin/api/expenses',fields:[['title','وصف المصروف','text',true],['category','التصنيف','text'],['amount','المبلغ بالدرهم','number',true],['expense_date','التاريخ','date'],['notes','ملاحظات','text']]}
};
if(createButton)createButton.hidden=!createViews[current];
function buildEditor(item=null){
const config=editorOverride||createViews[current];if(!config||!createButton)return;
editingId=item?.id??null;editorTitle.textContent=editingId?'تعديل '+config.title.replace('إضافة ','') : config.title;editorFields.replaceChildren();editorError.textContent='';
config.fields.forEach(([name,label,type,required])=>{const wrap=document.createElement('label');wrap.style.display='grid';wrap.style.gap='5px';wrap.textContent=label;const input=document.createElement('input');input.name=name;input.type=type;input.required=Boolean(required&&!editingId);if(type==='number')input.step='any';if(name==='active')input.placeholder='true أو false';input.style.cssText='background:#080d0b;color:white;border:1px solid #405647;border-radius:8px;padding:10px;min-width:180px';if(item&&item[name]!=null)input.value=String(item[name]);wrap.append(input);editorFields.append(wrap)});
if(current==='purchases')editorFields.querySelector('[name="status"]').value='received';
editor.hidden=false;
}
function openEditor(){buildEditor()}
if(createButton)createButton.addEventListener('click',openEditor);
document.getElementById('pg-rows').addEventListener('click',async event=>{const history=event.target.closest('[data-history-id]');if(history){try{const response=await fetch('/admin/api/suppliers/'+encodeURIComponent(history.dataset.historyId)+'/payments',{headers:{Accept:'application/json'}}),payload=await response.json();if(!response.ok||!payload.ok)throw new Error(payload.error||'تعذر تحميل سجل الأداءات');metrics.replaceChildren();const heading=document.createElement('h3');heading.textContent='سجل أداءات المورد';metrics.append(heading);(payload.data||[]).forEach(item=>{const line=document.createElement('p');line.textContent=[item.created_at,item.amount+' د.م.',item.method,item.note].filter(Boolean).join(' — ');metrics.append(line)});status.textContent='عدد الأداءات: '+(payload.data||[]).length}catch(error){status.textContent=error.message}return}const details=event.target.closest('[data-details-id]');if(details){try{const response=await fetch('/admin/api/purchases/'+encodeURIComponent(details.dataset.detailsId),{headers:{Accept:'application/json'}}),payload=await response.json();if(!response.ok||!payload.ok)throw new Error(payload.error||'تعذر تحميل تفاصيل الفاتورة');const purchase=payload.data;metrics.replaceChildren();const heading=document.createElement('h3');heading.textContent='تفاصيل الفاتورة '+purchase.reference;metrics.append(heading);const summary=document.createElement('p');summary.textContent='المورد: '+purchase.supplier_name+' — الإجمالي: '+purchase.total+' د.م. — المدفوع: '+purchase.paid+' د.م. — الحالة: '+purchase.status;metrics.append(summary);(purchase.items||[]).forEach(item=>{const line=document.createElement('p');line.textContent=item.product_name+' — '+item.quantity+' × '+item.unit_cost+' = '+item.total+' د.م.';metrics.append(line)});status.textContent='تفاصيل فاتورة المشتريات'}catch(error){status.textContent=error.message}return}const payment=event.target.closest('[data-payment-id]');if(payment){const supplierId=payment.dataset.paymentId;editorOverride={title:'تسجيل أداء للمورد',url:'/admin/api/suppliers/'+encodeURIComponent(supplierId)+'/payments',fields:[['amount','مبلغ الأداء بالدرهم','number',true],['method','طريقة الأداء (cash/bank/transfer)','text',true],['note','ملاحظة','text']]};buildEditor();return}const receive=event.target.closest('[data-receive-id]');if(receive){const id=receive.dataset.receiveId,token=document.querySelector('meta[name="csrf-token"]')?.content||'';status.textContent='جارٍ تأكيد استلام المشتريات…';try{const response=await fetch('/admin/api/purchases/'+encodeURIComponent(id)+'/receive',{method:'POST',headers:{Accept:'application/json','x-csrf-token':token}}),payload=await response.json();if(!response.ok||!payload.ok)throw new Error(payload.error||'تعذر استلام المشتريات');status.textContent='تم الاستلام وتحديث المخزون';await load()}catch(error){status.textContent=error.message}return}const toggle=event.target.closest('[data-toggle-id]');if(toggle){const item=currentRows.find(row=>String(row.id)===toggle.dataset.toggleId);if(!item)return;const active=!item.active,token=document.querySelector('meta[name="csrf-token"]')?.content||'';const url=current==='suppliers'?'/admin/api/suppliers/'+encodeURIComponent(item.id):'/admin/api/'+current+'/'+encodeURIComponent(item.id)+'/active';const body=current==='suppliers'?{name:item.name,phone:item.phone,address:item.address,notes:item.notes,active}:{active};status.textContent='جارٍ تحديث الحالة…';try{const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json','x-csrf-token':token},body:JSON.stringify(body)}),payload=await response.json();if(!response.ok||!payload.ok)throw new Error(payload.error||'تعذر تحديث الحالة');await load()}catch(error){status.textContent=error.message}return}const button=event.target.closest('[data-edit-id]');if(!button)return;const item=currentRows.find(row=>String(row.id)===button.dataset.editId);if(item)buildEditor(item)});
document.getElementById('pg-editor-cancel').addEventListener('click',()=>{editor.hidden=true;editingId=null;editorOverride=null});
editor.addEventListener('submit',async event=>{
event.preventDefault();const config=editorOverride||createViews[current];if(!config)return;
const data=Object.fromEntries(new FormData(editor).entries());
for(const [key,value] of Object.entries(data)){if(value==='')delete data[key];else if(['supplierId','productId','quantity','unitCost','paid','category_id','purchase_price','selling_price','low_stock_threshold','sort_order','amount'].includes(key))data[key]=Number(value);}
if(data.active!==undefined)data.active=String(data.active).toLowerCase()==='true';
if(current==='purchases'){data.items=[{productId:data.productId,quantity:data.quantity,unitCost:data.unitCost}];delete data.productId;delete data.quantity;delete data.unitCost;}
const token=document.querySelector('meta[name="csrf-token"]')?.content||'';
editorError.textContent='جارٍ الحفظ…';
try{const response=await fetch(config.url+(editingId?'/'+encodeURIComponent(editingId):''),{method:config.method||'POST',headers:{'Content-Type':'application/json','Accept':'application/json','x-csrf-token':token},body:JSON.stringify(data)});const payload=await response.json();if(!response.ok||!payload.ok)throw new Error(payload.error||'تعذر الحفظ');editor.hidden=true;editingId=null;editorOverride=null;status.textContent='تم الحفظ بنجاح';await load()}catch(error){editorError.textContent=error.message}
});

const title=document.getElementById('pg-title'),head=document.getElementById('pg-headings'),rows=document.getElementById('pg-rows'),status=document.getElementById('pg-status'),search=document.getElementById('pg-search'),metrics=document.getElementById('pg-metrics');
function addCell(row,value){const td=document.createElement('td');td.textContent=value==null?'—':String(value);row.append(td)}
async function load(){
const view=views[current];title.textContent=view.title;status.textContent='جارٍ تحميل البيانات…';rows.replaceChildren();head.replaceChildren();metrics.replaceChildren();
if(view.headers){const header=document.createElement('tr');view.headers.forEach(label=>{const th=document.createElement('th');th.textContent=label;header.append(th)});if(['products','categories','suppliers','purchases'].includes(current)){const th=document.createElement('th');th.textContent='إجراء';header.append(th)}head.append(header)}
try{
const url=new URL(view.url,location.origin),query=search.value.trim();if(query&&view.filter)url.searchParams.set(view.filter,query);
const response=await fetch(url,{headers:{Accept:'application/json'}}),payload=await response.json();
if(!response.ok)throw new Error(payload.error||'تعذر تحميل البيانات');
const data=payload.data;
if(view.metrics&&data&&typeof data==='object'&&!Array.isArray(data)){
const labels={revenue:'المبيعات',returns:'المرتجعات',cogs:'تكلفة البضاعة',gross_profit:'الربح الإجمالي',expenses:'المصاريف',net_profit:'صافي الربح',sales_count:'عدد عمليات البيع',expense_count:'عدد المصاريف',average_sale:'متوسط البيع'};
Object.entries(labels).forEach(([key,label])=>{const card=document.createElement('div');card.className='pg-metric';card.textContent=label+': '+(data[key]??0)+(key.includes('count')?'':' د.م.');metrics.append(card)});status.textContent='تم تحميل الملخص';
}else{
const list=Array.isArray(data)?data:[];currentRows=list;list.forEach(item=>{const row=document.createElement('tr');view.keys.forEach(key=>addCell(row,key==='active'?(item[key]?'نشط':'موقوف'):item[key]));if(['products','categories','suppliers','purchases'].includes(current)){const cell=document.createElement('td');if(['products','categories','suppliers'].includes(current)){const button=document.createElement('button');button.type='button';button.textContent='تعديل';button.dataset.editId=String(item.id);cell.append(button)}if(current==='suppliers'){const pay=document.createElement('button');pay.type='button';pay.textContent='تسجيل أداء';pay.dataset.paymentId=String(item.id);cell.append(pay);const history=document.createElement('button');history.type='button';history.textContent='سجل الأداءات';history.dataset.historyId=String(item.id);cell.append(history)}if(current==='products'||current==='categories'||current==='suppliers'){const toggleButton=document.createElement('button');toggleButton.type='button';toggleButton.textContent=item.active?'إيقاف':'تفعيل';toggleButton.dataset.toggleId=String(item.id);cell.append(toggleButton)}if(current==='purchases'){const details=document.createElement('button');details.type='button';details.textContent='تفاصيل الفاتورة';details.dataset.detailsId=String(item.id);cell.append(details)}if(current==='purchases'&&item.status==='draft'){const receiveButton=document.createElement('button');receiveButton.type='button';receiveButton.textContent='تأكيد الاستلام';receiveButton.dataset.receiveId=String(item.id);cell.append(receiveButton)}row.append(cell)}rows.append(row)});status.textContent=list.length?'عدد النتائج: '+list.length:'لا توجد بيانات حالياً';
}
}catch(error){status.textContent=error.message}
}
document.querySelector('.pg-tabs').addEventListener('click',event=>{const button=event.target.closest('[data-view]');if(!button||!views[button.dataset.view])return;current=button.dataset.view;if(editor){editor.hidden=true;editingId=null;editorOverride=null}if(createButton)createButton.hidden=!createViews[current];document.querySelectorAll('[data-view]').forEach(item=>item.setAttribute('aria-selected',String(item===button)));search.value='';search.placeholder=views[current].filter==='status'?'الحالة (اختياري)':'بحث بالاسم';load()});
document.getElementById('pg-refresh').addEventListener('click',load);search.addEventListener('keydown',event=>{if(event.key==='Enter')load()});load();
})();
</script></body></html>`);
  });
  return router;
}
module.exports = { createPostgresAdminUiRouter };

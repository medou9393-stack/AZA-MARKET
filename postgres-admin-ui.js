'use strict';

// Read-only PostgreSQL administration screens. Mutation forms are intentionally
// withheld until their CSRF and workflow UX can be verified end-to-end.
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
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#080D0B"><title>إدارة PostgreSQL | AZA MARKET</title><link rel="stylesheet" href="/css/app.css">
<style>
body{background:#080d0b;color:#e8f0eb;font-family:Arial,sans-serif}.pg-wrap{max-width:1200px;margin:auto;padding:22px}.pg-head,.pg-tools,.pg-tabs{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}.pg-tabs{justify-content:flex-start;margin:20px 0}.pg-tabs button,.pg-tools button{background:#153d2b;color:#e8f0eb;border:1px solid #27784c;border-radius:9px;padding:10px 16px;cursor:pointer}.pg-tabs button[aria-selected=true]{background:#20a45b;color:#06140b}.pg-panel{background:#111a15;border:1px solid #263a2d;border-radius:14px;padding:16px;overflow:auto}table{width:100%;border-collapse:collapse;min-width:650px}th,td{padding:12px;border-bottom:1px solid #263a2d;text-align:right}th{color:#8fcea8}.pg-tools input{background:#080d0b;color:white;border:1px solid #405647;border-radius:8px;padding:10px;min-width:190px}.pg-status{color:#9bd8af;min-height:24px}.pg-back{color:#9bd8af}.pg-metric{display:inline-block;background:#153d2b;padding:12px 18px;border-radius:10px;margin:4px}
</style></head><body><div class="pg-wrap"><header class="pg-head"><div><div style="color:#36c879;font-weight:bold">AZA MARKET</div><h1>لوحة PostgreSQL</h1><p style="color:#9eafa4">بيانات الإدارة من PostgreSQL — عرض فقط في هذه المرحلة</p></div><a class="pg-back" href="/admin">العودة للوحة القديمة</a></header>
<nav class="pg-tabs" aria-label="أقسام الإدارة">${tabs}</nav><section class="pg-panel"><div class="pg-tools"><h2 id="pg-title">الطلبات</h2><div><input id="pg-search" type="search" placeholder="بحث بالاسم أو الحالة"><button id="pg-refresh" type="button">تحديث</button></div></div><p id="pg-status" class="pg-status" role="status" aria-live="polite"></p><div id="pg-metrics"></div><table><thead id="pg-headings"></thead><tbody id="pg-rows"></tbody></table></section></div>
<script>
(function(){
const views={
orders:{title:'الطلبات',url:'/admin/api/orders',headers:['رقم الطلب','العميل','الحالة','الإجمالي','التاريخ'],keys:['order_number','customer_name','status','total','created_at'],filter:'status'},
sales:{title:'المبيعات',url:'/admin/api/sales',headers:['رقم الوصل','الإجمالي','المدفوع','الباقي','الربح','الحالة','التاريخ'],keys:['receipt_number','total','paid','change_amount','gross_profit','status','created_at'],filter:'status'},
movements:{title:'حركات المخزون',url:'/admin/api/inventory/movements',headers:['المنتج','النوع','الكمية','المخزون بعد الحركة','التاريخ'],keys:['product_name','type','quantity','stock_after','created_at']},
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
let current='orders';
const title=document.getElementById('pg-title'),head=document.getElementById('pg-headings'),rows=document.getElementById('pg-rows'),status=document.getElementById('pg-status'),search=document.getElementById('pg-search'),metrics=document.getElementById('pg-metrics');
function addCell(row,value){const td=document.createElement('td');td.textContent=value==null?'—':String(value);row.append(td)}
async function load(){
const view=views[current];title.textContent=view.title;status.textContent='جارٍ تحميل البيانات…';rows.replaceChildren();head.replaceChildren();metrics.replaceChildren();
if(view.headers){const header=document.createElement('tr');view.headers.forEach(label=>{const th=document.createElement('th');th.textContent=label;header.append(th)});head.append(header)}
try{
const url=new URL(view.url,location.origin),query=search.value.trim();if(query&&view.filter)url.searchParams.set(view.filter,query);
const response=await fetch(url,{headers:{Accept:'application/json'}}),payload=await response.json();
if(!response.ok)throw new Error(payload.error||'تعذر تحميل البيانات');
const data=payload.data;
if(view.metrics&&data&&typeof data==='object'&&!Array.isArray(data)){
const labels={revenue:'المبيعات',returns:'المرتجعات',cogs:'تكلفة البضاعة',gross_profit:'الربح الإجمالي',expenses:'المصاريف',net_profit:'صافي الربح',sales_count:'عدد عمليات البيع',expense_count:'عدد المصاريف',average_sale:'متوسط البيع'};
Object.entries(labels).forEach(([key,label])=>{const card=document.createElement('div');card.className='pg-metric';card.textContent=label+': '+(data[key]??0)+(key.includes('count')?'':' د.م.');metrics.append(card)});status.textContent='تم تحميل الملخص';
}else{
const list=Array.isArray(data)?data:[];list.forEach(item=>{const row=document.createElement('tr');view.keys.forEach(key=>addCell(row,key==='active'?(item[key]?'نشط':'موقوف'):item[key]));rows.append(row)});status.textContent=list.length?'عدد النتائج: '+list.length:'لا توجد بيانات حالياً';
}
}catch(error){status.textContent=error.message}
}
document.querySelector('.pg-tabs').addEventListener('click',event=>{const button=event.target.closest('[data-view]');if(!button||!views[button.dataset.view])return;current=button.dataset.view;document.querySelectorAll('[data-view]').forEach(item=>item.setAttribute('aria-selected',String(item===button)));search.value='';search.placeholder=views[current].filter==='status'?'الحالة (اختياري)':'بحث بالاسم';load()});
document.getElementById('pg-refresh').addEventListener('click',load);search.addEventListener('keydown',event=>{if(event.key==='Enter')load()});load();
})();
</script></body></html>`);
  });
  return router;
}
module.exports = { createPostgresAdminUiRouter };

'use strict';

// Small PostgreSQL-native admin read console. Kept separate from SQLite EJS pages
// until the complete application cutover is approved and tested.
function createPostgresAdminUiRouter({ express, requireStaff } = {}) {
  if (!express || typeof express.Router !== 'function' || typeof requireStaff !== 'function') {
    throw new TypeError('Express and staff authorization are required');
  }
  const router = express.Router();
  router.get('/admin/pg', requireStaff, (req, res) => {
    const isAdmin = req.user?.role === 'admin';
    const tabs = [
      '<button data-view="orders">الطلبات</button>',
      '<button data-view="movements">حركات المخزون</button>',
      ...(isAdmin ? ['<button data-view="products">المنتجات</button>', '<button data-view="categories">الفئات</button>'] : [])
    ].join('');
    res.status(200).type('html').send(`<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#080D0B"><title>إدارة PostgreSQL | AZA MARKET</title><link rel="stylesheet" href="/css/app.css">
<style>
body{background:#080d0b;color:#e8f0eb;font-family:Arial,sans-serif}.pg-wrap{max-width:1200px;margin:auto;padding:22px}.pg-head,.pg-tools,.pg-tabs{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}.pg-tabs{justify-content:flex-start;margin:20px 0}.pg-tabs button,.pg-tools button{background:#153d2b;color:#e8f0eb;border:1px solid #27784c;border-radius:9px;padding:10px 16px;cursor:pointer}.pg-tabs button[aria-selected=true]{background:#20a45b;color:#06140b}.pg-panel{background:#111a15;border:1px solid #263a2d;border-radius:14px;padding:16px;overflow:auto}table{width:100%;border-collapse:collapse;min-width:650px}th,td{padding:12px;border-bottom:1px solid #263a2d;text-align:right}th{color:#8fcea8}.pg-tools input{background:#080d0b;color:white;border:1px solid #405647;border-radius:8px;padding:10px;min-width:220px}.pg-status{color:#9bd8af;min-height:24px}.pg-back{color:#9bd8af}
</style></head><body><div class="pg-wrap"><header class="pg-head"><div><div style="color:#36c879;font-weight:bold">AZA MARKET</div><h1>لوحة PostgreSQL التجريبية</h1><p style="color:#9eafa4">قراءة مباشرة وآمنة من واجهات الإدارة الجديدة</p></div><a class="pg-back" href="/admin">العودة للوحة القديمة</a></header>
<nav class="pg-tabs" aria-label="أقسام الإدارة">${tabs}</nav><section class="pg-panel"><div class="pg-tools"><h2 id="pg-title">الطلبات</h2><div><input id="pg-search" type="search" placeholder="بحث أو رقم المنتج"><button id="pg-refresh" type="button">تحديث</button></div></div><p id="pg-status" class="pg-status" role="status"></p><table><thead id="pg-headings"></thead><tbody id="pg-rows"></tbody></table></section></div>
<script>
(function(){
const views={orders:{title:'الطلبات',url:'/admin/api/orders',headers:['رقم الطلب','العميل','الحالة','الإجمالي','التاريخ'],keys:['order_number','customer_name','status','total','created_at']},movements:{title:'حركات المخزون',url:'/admin/api/inventory/movements',headers:['المنتج','النوع','الكمية','المخزون بعد الحركة','التاريخ'],keys:['product_name','type','quantity','stock_after','created_at']},products:{title:'المنتجات',url:'/admin/api/products',headers:['المنتج','SKU','الباركود','سعر البيع','المخزون','الحالة'],keys:['name_ar','sku','barcode','selling_price','stock','active']},categories:{title:'الفئات',url:'/admin/api/categories',headers:['الفئة','الاسم الفرنسي','الحالة'],keys:['name_ar','name_fr','active']}};
let current='orders';const title=document.getElementById('pg-title'),head=document.getElementById('pg-headings'),rows=document.getElementById('pg-rows'),status=document.getElementById('pg-status'),search=document.getElementById('pg-search');
function cell(value){const td=document.createElement('td');td.textContent=value==null?'—':String(value);return td}
async function load(){const v=views[current];title.textContent=v.title;status.textContent='جارٍ تحميل البيانات…';rows.replaceChildren();head.replaceChildren();const tr=document.createElement('tr');v.headers.forEach(x=>{const th=document.createElement('th');th.textContent=x;tr.append(th)});head.append(tr);
try{const url=new URL(v.url,location.origin);if(search.value.trim()&&current==='products')url.searchParams.set('q',search.value.trim());const response=await fetch(url,{headers:{Accept:'application/json'}});const payload=await response.json();if(!response.ok)throw new Error(payload.error||'تعذر تحميل البيانات');const data=Array.isArray(payload.data)?payload.data:[];data.forEach(item=>{const row=document.createElement('tr');v.keys.forEach(key=>row.append(cell(key==='active'?(item[key]?'نشط':'موقوف'):item[key])));rows.append(row)});status.textContent=data.length?'عدد النتائج: '+data.length:'لا توجد بيانات حالياً';}
catch(error){status.textContent=error.message}}
document.querySelector('.pg-tabs').addEventListener('click',e=>{const b=e.target.closest('[data-view]');if(!b)return;current=b.dataset.view;document.querySelectorAll('[data-view]').forEach(x=>x.setAttribute('aria-selected',String(x===b)));search.value='';load()});
document.getElementById('pg-refresh').addEventListener('click',load);search.addEventListener('keydown',e=>{if(e.key==='Enter')load()});document.querySelector('[data-view="orders"]')?.setAttribute('aria-selected','true');load();
})();
</script></body></html>`);
  });
  return router;
}
module.exports = { createPostgresAdminUiRouter };

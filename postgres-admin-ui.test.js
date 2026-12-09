'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createPostgresAdminUiRouter } = require('./postgres-admin-ui');

function expressStub() {
  return { Router() {
    return { routes: [], get(path, ...handlers) { this.routes.push({ method: 'GET', path, handlers }); } };
  } };
}
function response() {
  return { code: 200, typeValue: '', body: '',
    status(code) { this.code = code; return this; },
    type(value) { this.typeValue = value; return this; },
    send(value) { this.body = value; return this; }
  };
}
function invoke(role, permissions = []) {
  const guard = (_req, _res, next) => next();
  const router = createPostgresAdminUiRouter({ express: expressStub(), requireStaff: guard });
  const route = router.routes.find(item => item.path === '/admin/pg');
  assert.ok(route);
  const res = response();
  route.handlers[1]({ user: { role, permissions } }, res);
  return res;
}
const staff = invoke('staff', ['cash','pos','orders','scanner','inventory.read']);
assert.equal(staff.code, 200);
assert.equal(staff.typeValue, 'html');
assert.match(staff.body, /data-view="cash"/);
assert.match(staff.body, /صندوق الكاشير/);
assert.match(staff.body, /pg-cash-open/);
assert.match(staff.body, /pg-cash-close-form/);
assert.match(staff.body, /\/admin\/api\/cash\/open/);
assert.match(staff.body, /data-view="pos"/);
assert.match(staff.body, /نقطة البيع POS/);
assert.match(staff.body, /pg-pos-search/);
assert.match(staff.body, /pg-pos-checkout/);
assert.match(staff.body, /\/admin\/api\/pos\/products/);
assert.match(staff.body, /\/admin\/api\/sales/);
assert.match(staff.body, /window.print\(\)/);
assert.match(staff.body, /paymentMethod:'cash'/);
assert.match(staff.body, /pg-pos-customer-search/);
assert.match(staff.body, /customerId:posCustomer/);
assert.match(staff.body, /data-sale-id/);
assert.match(staff.body, /تفاصيل الوصل والمرتجعات/);
assert.match(staff.body, /\/returns/);
assert.match(staff.body, /إعادة طباعة الوصل/);
assert.match(staff.body, /إرجاع السلعة للمخزون/);
assert.match(staff.body, /data-view="orders"/);
assert.match(staff.body, /data-order-id/);
assert.match(staff.body, /تفاصيل وإجراءات/);
assert.match(staff.body, /data-picking-actual/);
assert.match(staff.body, /data-picking-reason/);
assert.match(staff.body, /تأكيد الطلب وحجز المخزون/);
assert.match(staff.body, /حفظ الوزن والكميات/);
assert.match(staff.body, /فتح ماسح QR للتسليم/);
assert.match(staff.body, /\/admin\/picking\//);
assert.match(staff.body, /Accept:'application\/json'/);
assert.match(staff.body, /data-view="scanner"/);
assert.match(staff.body, /pg-camera-video/);
assert.match(staff.body, /\/admin\/api\/orders\/scan/);
assert.match(staff.body, /BarcodeDetector/);
assert.match(staff.body, /التحقق من الرمز وتنفيذ التسليم/);
assert.match(staff.body, /data-view="movements"/);
assert.doesNotMatch(staff.body, /data-view="products"/);
assert.doesNotMatch(staff.body, /data-view="categories"/);
const limitedStaff = invoke('staff', ['products.manage']);
assert.ok(limitedStaff.body.includes('data-view="products"'));
assert.ok(!limitedStaff.body.includes('data-view="cash"'));
const admin = invoke('admin');
assert.match(admin.body, /data-view="audit"/);
assert.match(admin.body, /سجل نشاط الموظفين/);
assert.match(admin.body, /\/admin\/api\/audit/);
assert.match(admin.body, /data-view="employees"/);
assert.match(admin.body, /الموظفون والصلاحيات/);
assert.match(admin.body, /\/admin\/api\/employees/);
assert.match(admin.body, /كلمة مرور أولية/);
assert.match(admin.body, /الصلاحيات/);
assert.match(admin.body, /data-edit-employee-id/);
assert.match(admin.body, /تعديل بيانات الموظف/);
assert.match(admin.body, /data-deactivate-employee-id/);
assert.match(admin.body, /data-view="inventory"/);
assert.match(admin.body, /الجرد ومراقبة المخزون/);
assert.match(admin.body, /\/admin\/api\/inventory\/levels/);
assert.match(admin.body, /data-stock-count-id/);
assert.match(admin.body, /تسجيل نتيجة الجرد/);
assert.match(admin.body, /countedStock/);
assert.match(admin.body, /config.suffix/);
assert.match(admin.body, /مخزون منخفض/);
assert.match(admin.body, /data-view="products"/);
assert.match(admin.body, /data-view="categories"/);
assert.match(admin.body, /AZA MARKET/);
assert.match(admin.body, /csrf-token/);
assert.match(admin.body, /\/admin\/api\/products/);
assert.match(admin.body, /\/admin\/api\/purchases/);
assert.match(admin.body, /x-csrf-token/);
assert.match(admin.body, /\/admin\/api\/expenses/);
assert.match(admin.body, /keys:\['name_ar','type','quantity','stock_after','created_at'\]/);
assert.doesNotMatch(admin.body, /keys:\['product_name','type','quantity'/);
assert.match(admin.body, /data-edit-id/);
assert.match(admin.body, /data-toggle-id/);
assert.match(admin.body, /data-payment-id/);
assert.match(admin.body, /data-history-id/);
assert.match(admin.body, /data-details-id/);
assert.match(admin.body, /سجل الأداءات/);
assert.match(admin.body, /تفاصيل الفاتورة/);
assert.match(admin.body, /data-edit-purchase-id/);
assert.match(admin.body, /if\(purchaseStatus\)purchaseStatus.value='draft'/);
assert.match(admin.body, /input.required=Boolean\(required\)/);
assert.match(admin.body, /itemsJson/);
assert.match(admin.body, /input.rows=7/);
assert.match(admin.body, /productId.*quantity.*unitCost/);
assert.match(admin.body, /تعديل المسودة/);
assert.match(admin.body, /JSON.parse\(data.itemsJson\)/);
assert.match(admin.body, /data-receive-id/);
assert.match(admin.body, /إنشاء مسودة مشتريات/);
assert.match(admin.body, /status='draft'/);
assert.match(admin.body, /خاص الفاتورة تحتوي على منتج واحد على الأقل/);
assert.match(admin.body, /\/payments/);
assert.match(admin.body, /\/receive/);
assert.match(admin.body, /editorOverride\|\|createViews\[current\]/);
assert.match(admin.body, /pg-editor-cancel'[\s\S]*?editorOverride=null/);
assert.match(admin.body, /الحالة \(true أو false\)/);
assert.match(admin.body, /data.active=String\(data.active\).toLowerCase\(\)==='true'/);
assert.match(admin.body, /\/active/);
assert.match(admin.body, /x-csrf-token/);
assert.match(admin.body, /تعديل/);
assert.match(admin.body, /config.url\+\(editingId\?/);
assert.match(admin.body, /document.getElementById\('pg-rows'\)\.addEventListener/);
const inlineScript = admin.body.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(inlineScript, 'admin UI script exists');
assert.doesNotThrow(() => new vm.Script(inlineScript[1]), 'admin UI JavaScript parses');
assert.match(admin.body, /posSubmitting/);
assert.match(admin.body, /المبلغ المستلم أقل من الإجمالي/);
assert.match(admin.body, /المخزون المتاح/);
console.log('PASS PostgreSQL admin UI role visibility tests');

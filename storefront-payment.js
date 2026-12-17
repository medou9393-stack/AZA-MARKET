'use strict';

const CASH_AT_HANDOVER_ONLY = 'الدفع نقداً فقط عند استلام الطلب أو عند التوصيل.';

function isCashAtHandoverOrder(body) {
  return [body?.payment_method, body?.paymentMethod].every(value => value === undefined || value === 'cash');
}

module.exports = { CASH_AT_HANDOVER_ONLY, isCashAtHandoverOrder };

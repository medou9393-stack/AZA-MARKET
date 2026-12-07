'use strict';

const unitLabels = {
  piece: 'وحدة',
  kg: 'كغ',
  gram: 'غرام',
  liter: 'لتر',
  box: 'علبة'
};

const statusLabels = {
  NEW: 'طلب جديد',
  CONFIRMED: 'تم التأكيد',
  PREPARING: 'قيد التحضير',
  READY_FOR_PICKUP: 'جاهز للاستلام',
  OUT_FOR_DELIVERY: 'في الطريق',
  DELIVERED: 'مكتمل',
  CANCELLED: 'ملغى'
};

const categoryLabels = {
  rent: 'إيجار',
  utilities: 'ماء وكهرباء',
  salaries: 'أجور',
  transport: 'نقل',
  maintenance: 'صيانة',
  marketing: 'تسويق',
  other: 'أخرى'
};

function mad(value) {
  return `${Number(value || 0).toLocaleString('fr-MA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} د.م.`;
}

function num(value) {
  return Number(value || 0).toLocaleString('fr-MA', { maximumFractionDigits: 2 });
}

function date(value, withTime = false) {
  if (!value) return '—';
  const d = new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return value;
  return new Intl.DateTimeFormat('ar-MA', {
    timeZone: 'Africa/Casablanca',
    day: '2-digit', month: 'short', year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {})
  }).format(d);
}

function datetime(value) { return date(value, true); }

function orderRef(id) { return `AZA-${String(id).padStart(6, '0')}`; }

function receiptRef(id) { return `REC-${String(id).padStart(6, '0')}`; }

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

module.exports = { unitLabels, statusLabels, categoryLabels, mad, num, date, datetime, orderRef, receiptRef, escapeHtml };

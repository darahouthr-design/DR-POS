import type { LanguageCode } from '../types';

export interface InvoiceCopy {
  lang: LanguageCode;
  headerTitle: string;
  headerSubtitle: string;
  orderNumberLabel: string;
  dateTimeLabel: string;
  customerNameLabel: string;
  phoneLabel: string;
  addressLabel: string;
  storeGroupLabel: string;
  staffLabel: string;
  itemQtyHeader: string;
  amountHeader: string;
  subtotalLabel: string;
  discountLabel: string;
  totalAmountLabel: string;
  paymentStatusLabel: string;
  paidLabel: string;
  unpaidLabel: string;
  dueDateLabel: string;
  notePrefix: string;
  footerText: string;
}

export const INVOICE_LANGUAGE_LABELS: Record<LanguageCode, string> = {
  en: 'English (EN)',
  kr: '한국어 (KR)',
  kh: 'ភាសាខ្មែរ (KH)',
};

export function normalizeInvoiceLanguage(
  val: unknown,
  fallback: LanguageCode = 'kr'
): LanguageCode {
  if (val === 'en' || val === 'kr' || val === 'kh') {
    return val;
  }
  return fallback;
}

const INVOICE_COPY_MAP: Record<LanguageCode, InvoiceCopy> = {
  kr: {
    lang: 'kr',
    headerTitle: 'DR-POS 영수증',
    headerSubtitle: '주문 확인서 / 거래명세표',
    orderNumberLabel: '주문번호:',
    dateTimeLabel: '주문일시:',
    customerNameLabel: '고객성명:',
    phoneLabel: '전화번호:',
    addressLabel: '배송주소:',
    storeGroupLabel: '매장 / 그룹:',
    staffLabel: '담당직원:',
    itemQtyHeader: '품목명 / 수량',
    amountHeader: '금액',
    subtotalLabel: '소계금액:',
    discountLabel: '할인금액',
    totalAmountLabel: '총 합계금액:',
    paymentStatusLabel: '결제상태:',
    paidLabel: '결제완료',
    unpaidLabel: '미결제',
    dueDateLabel: '결제예정일:',
    notePrefix: '비고: ',
    footerText: '이용해 주셔서 감사합니다 · DR-POS',
  },
  en: {
    lang: 'en',
    headerTitle: 'DR-POS INVOICE',
    headerSubtitle: 'Order Confirmation / Sales Receipt',
    orderNumberLabel: 'Invoice No:',
    dateTimeLabel: 'Date & Time:',
    customerNameLabel: 'Customer:',
    phoneLabel: 'Phone:',
    addressLabel: 'Address:',
    storeGroupLabel: 'Store / Group:',
    staffLabel: 'Sales Staff:',
    itemQtyHeader: 'Item / Qty',
    amountHeader: 'Amount',
    subtotalLabel: 'Subtotal:',
    discountLabel: 'Discount',
    totalAmountLabel: 'Total Amount:',
    paymentStatusLabel: 'Payment Status:',
    paidLabel: 'Paid',
    unpaidLabel: 'Unpaid',
    dueDateLabel: 'Due Date:',
    notePrefix: 'Note: ',
    footerText: 'Thank you for your business · DR-POS',
  },
  kh: {
    lang: 'kh',
    headerTitle: 'វិក្កយបត្រ DR-POS',
    headerSubtitle: 'បង្កាន់ដៃបញ្ជាទិញ / វិក្កយបត្រលក់',
    orderNumberLabel: 'លេខវិក្កយបត្រ៖',
    dateTimeLabel: 'កាលបរិច្ឆេទ៖',
    customerNameLabel: 'ឈ្មោះអតិថិជន៖',
    phoneLabel: 'លេខទូរស័ព្ទ៖',
    addressLabel: 'អាសយដ្ឋានដឹកជញ្ជូន៖',
    storeGroupLabel: 'ហាង / Group៖',
    staffLabel: 'បុគ្គលិកលក់៖',
    itemQtyHeader: 'ឈ្មោះទំនិញ / ចំនួន',
    amountHeader: 'ទឹកប្រាក់',
    subtotalLabel: 'សរុបរង៖',
    discountLabel: 'បញ្ចុះតម្លៃ',
    totalAmountLabel: 'សរុបទឹកប្រាក់៖',
    paymentStatusLabel: 'ស្ថានភាពទូទាត់៖',
    paidLabel: 'ទូទាត់រួច',
    unpaidLabel: 'មិនទាន់ទូទាត់',
    dueDateLabel: 'ថ្ងៃណាត់ទូទាត់៖',
    notePrefix: 'ចំណាំ៖ ',
    footerText: 'សូមអរគុណសម្រាប់ការគាំទ្រ · DR-POS',
  },
};

export function getInvoiceCopy(lang?: unknown): InvoiceCopy {
  const normalized = normalizeInvoiceLanguage(lang, 'kr');
  return INVOICE_COPY_MAP[normalized];
}

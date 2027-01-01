export function formatYuan(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`;
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatShortClock(iso: string | null | undefined): string {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function orderStatusLabel(status: string): { text: string; tone: 'ok' | 'warn' | 'off' | 'neutral' } {
  switch (status) {
    case 'delivered':
      return { text: '已支付·已自动发货', tone: 'ok' };
    case 'paid':
      return { text: '已支付·发卡中', tone: 'warn' };
    case 'pending_payment':
      return { text: '待支付（已锁库）', tone: 'warn' };
    case 'expired':
      return { text: '已超时·库存已释放', tone: 'off' };
    case 'cancelled':
      return { text: '已取消·库存已释放', tone: 'neutral' };
    case 'refunded':
      return { text: '已退款', tone: 'neutral' };
    default:
      return { text: status, tone: 'neutral' };
  }
}

export function cardKeyStatusLabel(status: string): { text: string; tone: 'ok' | 'warn' | 'off' | 'neutral' } {
  switch (status) {
    case 'available':
      return { text: '可售余额', tone: 'ok' };
    case 'locked':
      return { text: '下单预占中', tone: 'warn' };
    case 'sold':
      return { text: '已发放', tone: 'neutral' };
    case 'void':
      return { text: '已作废', tone: 'off' };
    default:
      return { text: status, tone: 'neutral' };
  }
}

export function emailNotificationStatusLabel(
  status: string | null | undefined
): { text: string; tone: 'ok' | 'warn' | 'off' | 'neutral' } {
  switch (status) {
    case 'sent':
      return { text: '邮件已发', tone: 'ok' };
    case 'pending':
      return { text: '邮件发送中', tone: 'warn' };
    case 'failed':
      return { text: '邮件发送失败', tone: 'off' };
    case 'skipped_unconfigured':
      return { text: '未配置 SMTP', tone: 'neutral' };
    default:
      return { text: '未触发', tone: 'neutral' };
  }
}

export function productTypeUnit(productType?: string | null): string {
  if (productType === 'account') return '个';
  return '张';
}

export function productTypeLabel(productType?: string | null): string {
  if (productType === 'account') return '成品号';
  return '卡密';
}

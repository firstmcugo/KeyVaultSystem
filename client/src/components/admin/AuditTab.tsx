import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../../api/client';
import { formatTime } from '../../utils/format';

interface AuditTabProps {
  refreshSignal: number;
  onNotice: (type: 'ok' | 'error', text: string) => void;
}

export function AuditTab({ refreshSignal, onNotice }: AuditTabProps) {
  const [auditLogs, setAuditLogs] = useState<
    Awaited<ReturnType<typeof api.getAuditLogs>>['logs']
  >([]);

  const loadAuditLogs = useCallback(async () => {
    try {
      const res = await api.getAuditLogs();
      setAuditLogs(res.logs);
    } catch (err) {
      onNotice('error', err instanceof ApiError ? err.message : '加载审计日志失败');
    }
  }, [onNotice]);

  useEffect(() => {
    void loadAuditLogs();
  }, [loadAuditLogs, refreshSignal]);

  return (
    <section className="kv-panel kv-scroll-panel">
      <div className="kv-panel-head">
        <span className="kv-panel-title">安全与操作审计日志（最近 80 条）</span>
      </div>
      <div className="kv-table-scroll">
        <table className="kv-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>操作者</th>
              <th>动作</th>
              <th>目标对象</th>
              <th>来源 IP</th>
            </tr>
          </thead>
          <tbody>
            {auditLogs.length === 0 ? (
              <tr>
                <td colSpan={5} style={{ textAlign: 'center', color: 'var(--kv-ink-muted)' }}>
                  暂无操作审计日志
                </td>
              </tr>
            ) : (
              auditLogs.map((log) => (
                <tr key={log.id}>
                  <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-secondary)' }}>
                    {formatTime(log.createdAt)}
                  </td>
                  <td className="mono">
                    {log.actorUsername} ({log.actorRole})
                  </td>
                  <td className="mono" style={{ fontWeight: 500 }}>
                    {log.action}
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {log.targetType}
                    {log.targetId ? `:${log.targetId}` : ''}
                  </td>
                  <td className="mono" style={{ fontSize: 12, color: 'var(--kv-ink-muted)' }}>
                    {log.ipAddress || '—'}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

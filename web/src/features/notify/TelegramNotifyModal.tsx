import { useEffect, useState } from 'react';
import { api, message, type TelegramNotifyConfig, type TelegramNotifyDraft } from '../../shared/api';
import { Modal } from '../../shared/Modal';

const defaultAPIBase = 'https://api.telegram.org';
const blank: TelegramNotifyDraft = {
  enabled: false,
  bot_token: '',
  chat_id: '',
  api_base: defaultAPIBase,
  failure_threshold: 2,
  notify_recovery: true,
};

function toDraft(config: TelegramNotifyConfig): TelegramNotifyDraft {
  return {
    enabled: config.enabled,
    bot_token: '',
    chat_id: config.chat_id,
    api_base: config.api_base || defaultAPIBase,
    failure_threshold: config.failure_threshold || 2,
    notify_recovery: config.notify_recovery,
  };
}

export function TelegramNotifyModal({ close }: { close: () => void }) {
  const [form, setForm] = useState<TelegramNotifyDraft>(blank);
  const [hasToken, setHasToken] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api<TelegramNotifyConfig>('/api/notify/telegram', 'GET', undefined, controller.signal)
      .then(config => { setForm(toDraft(config)); setHasToken(config.has_token); })
      .catch(e => { if (!controller.signal.aborted) setError(message(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);

  function update<K extends keyof TelegramNotifyDraft>(key: K, value: TelegramNotifyDraft[K]) {
    setForm(current => ({ ...current, [key]: value }));
    setError('');
    setNotice('');
  }

  async function save() {
    if (saving || testing) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const config = await api<TelegramNotifyConfig>('/api/notify/telegram', 'PUT', form);
      setForm(toDraft(config));
      setHasToken(config.has_token);
      setNotice('Telegram 通知配置已保存');
    } catch (e) { setError(message(e)); }
    finally { setSaving(false); }
  }

  async function test() {
    if (saving || testing) return;
    setTesting(true); setError(''); setNotice('');
    try {
      await api('/api/notify/telegram/test', 'POST', form);
      setNotice('测试消息已发送');
    } catch (e) { setError(message(e)); }
    finally { setTesting(false); }
  }

  return <Modal title="Telegram 通知" subtitle="只发送服务离线与恢复提醒" close={close} className="notify-modal">
    <div className="modal-body notify-body">
      {loading ? <p className="empty compact" role="status">正在读取通知配置…</p> : <>
        {error && <p className="status-note error" role="alert">{error}</p>}
        {notice && <p className="status-note success" role="status">{notice}</p>}
        <div className="sec-box notify-section">
          <div className="sec-title"><span>发送通道</span><span className="badge">Telegram Bot</span></div>
          <label className="check"><input type="checkbox" checked={form.enabled} onChange={event => update('enabled', event.target.checked)} />启用 Telegram 故障通知</label>
          <p className="field-help">探活连续失败达到阈值后发送离线提醒，恢复上线时可再发送一条恢复提醒。</p>
        </div>
        <div className="sec-box notify-section">
          <div className="sec-title">Bot 配置</div>
          <div className="grid-2">
            <label>Bot Token
              <input type="password" value={form.bot_token} autoComplete="off" placeholder={hasToken ? '已保存，留空保持不变' : '粘贴 Telegram Bot Token'} onChange={event => update('bot_token', event.target.value)} />
            </label>
            <label>Chat ID
              <input value={form.chat_id} inputMode="text" placeholder="例如：-1001234567890" onChange={event => update('chat_id', event.target.value)} />
            </label>
          </div>
          <label>API 反代地址（可选）
            <input type="url" value={form.api_base} placeholder={defaultAPIBase} onChange={event => update('api_base', event.target.value)} />
          </label>
          <p className="field-help">默认使用官方地址；如无法直连可填写自建反代地址。</p>
        </div>
        <div className="sec-box notify-section">
          <div className="sec-title">告警策略</div>
          <div className="grid-2">
            <label>连续失败次数阈值
              <input type="number" min="1" max="10" step="1" value={form.failure_threshold} onChange={event => update('failure_threshold', Number(event.target.value))} />
            </label>
            <label className="check notify-recovery"><input type="checkbox" checked={form.notify_recovery} onChange={event => update('notify_recovery', event.target.checked)} />发送恢复上线通知</label>
          </div>
        </div>
      </>}
    </div>
    {!loading && <div className="modal-foot">
      <span className="feedback">{hasToken ? 'Bot Token 已安全保存' : '尚未保存 Bot Token'}</span>
      <div className="foot-btns">
        <button type="button" className="btn" disabled={saving || testing} onClick={() => void test()}>{testing ? '正在发送…' : '发送测试'}</button>
        <button type="button" className="btn primary" disabled={saving || testing} onClick={() => void save()}>{saving ? '正在保存…' : '保存'}</button>
      </div>
    </div>}
  </Modal>;
}

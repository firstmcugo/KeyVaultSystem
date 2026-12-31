import { useEffect, useState } from 'react';

export function TweaksPanel() {
  const [open, setOpen] = useState(false);
  const [surface, setSurface] = useState<'soft' | 'white'>('soft');
  const [density, setDensity] = useState<'standard' | 'compact'>('standard');
  const [motion, setMotion] = useState<'on' | 'off'>('on');

  useEffect(() => {
    document.documentElement.setAttribute('data-surface', surface);
    document.documentElement.setAttribute('data-density', density);
    document.documentElement.setAttribute('data-motion', motion);
  }, [surface, density, motion]);

  return (
    <>
      {open && (
        <div className="kv-tweaks-panel" role="region" aria-label="Tweaks">
          <div className="kv-panel-head" style={{ padding: '12px 16px' }}>
            <span className="kv-panel-title mono" style={{ fontSize: 12 }}>
              Tweaks
            </span>
            <button
              type="button"
              className="kv-btn kv-btn-subtle kv-btn-sm"
              style={{ height: 24, fontSize: 11 }}
              onClick={() => setOpen(false)}
            >
              隐藏
            </button>
          </div>
          <div className="kv-panel-body" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="kv-field">
              <span className="kv-label">画布基底（Apple HIG）</span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                <button
                  type="button"
                  className={`kv-filter-btn ${surface === 'soft' ? 'is-active' : ''}`}
                  onClick={() => setSurface('soft')}
                >
                  柔雾灰 #F5F5F7
                </button>
                <button
                  type="button"
                  className={`kv-filter-btn ${surface === 'white' ? 'is-active' : ''}`}
                  onClick={() => setSurface('white')}
                >
                  纯白 #FFFFFF
                </button>
              </div>
            </div>

            <div className="kv-field">
              <span className="kv-label">列表与表格密度</span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                <button
                  type="button"
                  className={`kv-filter-btn ${density === 'standard' ? 'is-active' : ''}`}
                  onClick={() => setDensity('standard')}
                >
                  宽裕留白
                </button>
                <button
                  type="button"
                  className={`kv-filter-btn ${density === 'compact' ? 'is-active' : ''}`}
                  onClick={() => setDensity('compact')}
                >
                  紧凑
                </button>
              </div>
            </div>

            <div className="kv-field">
              <span className="kv-label">库存变动动效</span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                <button
                  type="button"
                  className={`kv-filter-btn ${motion === 'on' ? 'is-active' : ''}`}
                  onClick={() => setMotion('on')}
                >
                  开启
                </button>
                <button
                  type="button"
                  className={`kv-filter-btn ${motion === 'off' ? 'is-active' : ''}`}
                  onClick={() => setMotion('off')}
                >
                  静止
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <button
        type="button"
        className="kv-tweaks-trigger"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
      >
        Tweaks
      </button>
    </>
  );
}

/**
 * 主机运维健康状态卡：一张白卡内按格分隔，只有异常格的数值变色、可下钻。
 */
export interface StatusTile {
  key: string;
  label: string;
  value: string;
  tone: 'ok' | 'warn' | 'danger' | 'neutral';
  hint?: string;
  onClick?: () => void;
}

export function StatusBar({ tiles }: { tiles: StatusTile[] }) {
  return (
    <div className="ui-statusbar">
      <div className="ui-statusbar-tiles">
        {tiles.map((tile) =>
          tile.onClick ? (
            <button
              key={tile.key}
              type="button"
              className="ui-statusbar-tile"
              data-tone={tile.tone}
              onClick={tile.onClick}
            >
              <span className="ui-statusbar-label">{tile.label}</span>
              <span className="ui-statusbar-value">{tile.value}</span>
              {tile.hint ? <span className="ui-statusbar-hint">{tile.hint}</span> : null}
            </button>
          ) : (
            <div key={tile.key} className="ui-statusbar-tile" data-tone={tile.tone}>
              <span className="ui-statusbar-label">{tile.label}</span>
              <span className="ui-statusbar-value">{tile.value}</span>
              {tile.hint ? <span className="ui-statusbar-hint">{tile.hint}</span> : null}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

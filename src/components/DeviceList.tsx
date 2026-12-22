import { Client } from '../types';

interface DeviceListProps {
  clients: Client[];
  selectedClientId: string | null;
  onSelectClient: (clientId: string) => void;
  onRefresh: () => void;
  accountMode?: boolean;
  loading?: boolean;
}

export function DeviceList({
  clients,
  selectedClientId,
  onSelectClient,
  onRefresh,
  accountMode = false,
  loading = false,
}: DeviceListProps) {
  const title = accountMode ? 'Same-account devices' : 'Connected Devices';
  return (
    <div className="device-list" data-account-discovery={String(accountMode)}>
      <div className="device-list-header">
        <h3>
          {title} ({clients.length})
        </h3>
        <button onClick={onRefresh} className="refresh-btn">Refresh</button>
      </div>
      {loading && clients.length === 0 ? (
        <p className="no-devices loading-devices">Loading devices...</p>
      ) : clients.length === 0 ? (
        <p className="no-devices">
          {accountMode
            ? 'No other same-account devices online'
            : 'No other devices connected'}
        </p>
      ) : (
        <ul className="device-items">
          {clients.map((client) => (
            <li
              key={client.clientId}
              className={`device-item ${selectedClientId === client.clientId ? 'selected' : ''}`}
              onClick={() => onSelectClient(client.clientId)}
              data-device-id={client.clientId}
            >
              <span className="device-name">{client.name || 'Unknown'}</span>
              {accountMode && (
                <span className="device-status">{client.status || 'online'}</span>
              )}
              <span className="device-id">{client.clientId}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

import qrcode from 'qrcode-generator';

interface QrCodeProps {
  value: string;
  size?: number;
}

export function QrCode({ value, size = 200 }: QrCodeProps) {
  const qr = qrcode(0, 'M');
  qr.addData(value);
  qr.make();
  const count = qr.getModuleCount();
  const cells: Array<{ x: number; y: number }> = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) {
        cells.push({ x: col, y: row });
      }
    }
  }
  return (
    <div className="qr-code" data-qr-payload={value} data-qr-modules={count}>
      <svg
        viewBox={`0 0 ${count} ${count}`}
        width={size}
        height={size}
        role="img"
        aria-label="Pairing QR code"
        shapeRendering="crispEdges"
      >
        <rect width={count} height={count} fill="#ffffff" />
        {cells.map(({ x, y }) => (
          <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill="#111111" />
        ))}
      </svg>
    </div>
  );
}

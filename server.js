import { createApp } from './src/app.js';

const port = Number(process.env.PORT || 3000);
const server = createApp().listen(port, () => console.log(`Clipwell running on http://localhost:${port}`));
// Drop clients that send headers or bodies too slowly (downloads themselves may run long).
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 10_000;

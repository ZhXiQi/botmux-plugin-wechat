const PORT = Number(process.env.PORT || 9366);

export default {
  mode: "auto",
  port: PORT,
  pm2: {
    script: "./service/server.js",
    env: { PORT: String(PORT) },
    autorestart: true,
    killTimeoutMs: 10000,
  },
  urls({ host, port }) {
    return {
      healthUrl: `http://127.0.0.1:${port}/health`,
    };
  },
};

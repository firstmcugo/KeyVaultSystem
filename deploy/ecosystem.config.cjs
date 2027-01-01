module.exports = {
  apps: [
    {
      name: 'taotaoky-api',
      cwd: '/var/www/taotaoky/server',
      script: 'dist/server/src/index.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
      },
      time: true,
      out_file: '/var/log/taotaoky/api-out.log',
      error_file: '/var/log/taotaoky/api-error.log',
      merge_logs: true,
    },
  ],
};

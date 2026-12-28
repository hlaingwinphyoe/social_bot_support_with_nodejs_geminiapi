module.exports = {
  apps: [
    {
      name: 'lonlone-bot',
      script: 'dist/index.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      kill_timeout: 12000,
      env_production: {
        NODE_ENV: 'production',
      },
    },
  ],
};

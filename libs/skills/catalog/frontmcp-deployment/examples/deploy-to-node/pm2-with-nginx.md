---
name: pm2-with-nginx
reference: deploy-to-node
level: intermediate
description: 'Deploy a FrontMCP server on bare metal using PM2 for process management and NGINX for TLS termination.'
tags: [deployment, nx, node, pm2, nginx]
features:
  - 'Using PM2 with `-i max` for multi-core clustering and automatic restarts'
  - 'Configuring NGINX as a reverse proxy for TLS termination in front of the FrontMCP server'
  - 'Setting environment variables via `.env` for production configuration'
---

# PM2 Process Manager with NGINX Reverse Proxy

Deploy a FrontMCP server on bare metal using PM2 for process management and NGINX for TLS termination.

## Code

```bash
# Build the server
frontmcp build --target node

# Install PM2 globally
npm install -g pm2

# Start with cluster mode (one instance per CPU core), with the settings of the .env below:
# the bundle does not read the file itself
set -a; . ./.env; set +a
pm2 start dist/node/my-server.bundle.js --name frontmcp-server -i max

# Save the process list for auto-restart on reboot
pm2 save
pm2 startup
```

```nginx
# /etc/nginx/sites-available/mcp.example.com
server {
    listen 443 ssl;
    server_name mcp.example.com;

    ssl_certificate     /etc/ssl/certs/mcp.example.com.pem;
    ssl_certificate_key /etc/ssl/private/mcp.example.com.key;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

```bash
# .env
PORT=3000
NODE_ENV=production
# No FRONTMCP_BIND_ADDRESS here on purpose: the server binds 127.0.0.1 by default,
# which is exactly right when NGINX on the same host is the only thing talking to it.
# NGINX passes on the public name, which a server on 127.0.0.1 refuses with 403 "Invalid Host header" unless it is
# listed. The list replaces the loopback names: 127.0.0.1:3000 keeps a health check on this machine working.
FRONTMCP_ALLOWED_HOSTS=mcp.example.com,127.0.0.1:3000
# openssl rand -hex 32
MCP_SESSION_SECRET=replace-with-your-secret
REDIS_URL=redis://localhost:6379
LOG_LEVEL=info
```

```bash
# Enable the NGINX site and reload
sudo ln -s /etc/nginx/sites-available/mcp.example.com /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx

# Verify
curl https://mcp.example.com/healthz
```

## What This Demonstrates

- Using PM2 with `-i max` for multi-core clustering and automatic restarts
- Configuring NGINX as a reverse proxy for TLS termination in front of the FrontMCP server
- Setting environment variables via `.env` for production configuration

## Related

- See `deploy-to-node` for Docker Compose deployment, resource limits, and the full environment variable reference

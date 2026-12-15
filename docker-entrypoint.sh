#!/bin/sh
set -e

echo "Running database migrations..."
# PATH 里已由镜像注入 /opt/prisma-cli/node_modules/.bin（见 Dockerfile），
# 直接调二进制，别用 npx——npx 会在 /home/nextjs/.npm 建缓存，而该目录
# 属于 root，容器以 nextjs 身份启动时会 EACCES，迁移被静默跳过。
prisma migrate deploy --schema=/app/prisma/schema.prisma || echo "Migration failed or already applied"

echo "Starting server..."
exec node server.js

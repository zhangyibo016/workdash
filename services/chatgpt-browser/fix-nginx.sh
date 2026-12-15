#!/usr/bin/with-contenv bash
# 给镜像自带的 nginx 补一个 /chatgpt-desktop/ 子路径 location。
#
# 为什么需要：SELKIES_SUBFOLDER 让 selkies 本体（127.0.0.1:8082）把所有路由
# 挂到 /chatgpt-desktop/ 下，但镜像的 nginx（对外 3000）配置是写死的，
# 不认识这个前缀，请求会 404。workdash 的 Caddy 用同域名子路径反代本容器
# （网关只转发一个主机名，独立子域名走不通），所以这条前缀链路必须通。
# 前缀全程保留（proxy_pass 不带 URI），selkies 收到的就是带前缀的原始路径。

CONF=/etc/nginx/sites-enabled/default

if [ ! -f "$CONF" ]; then
  echo "[fix-nginx] $CONF 不存在，跳过"
  exit 0
fi

if grep -q "chatgpt-desktop" "$CONF"; then
  echo "[fix-nginx] 已打过补丁，跳过"
  exit 0
fi

# 在 error_page 行前插入 location 块（该锚点在每个默认站点里唯一）
sed -i '/error_page 500 502 503 504/i\
  location /chatgpt-desktop/ {\
    proxy_set_header        Upgrade $http_upgrade;\
    proxy_set_header        Connection "upgrade";\
    proxy_set_header        Host $host;\
    proxy_set_header        X-Real-IP $remote_addr;\
    proxy_set_header        X-Forwarded-For $proxy_add_x_forwarded_for;\
    proxy_set_header        X-Forwarded-Proto $scheme;\
    proxy_http_version      1.1;\
    proxy_read_timeout      3600s;\
    proxy_send_timeout      3600s;\
    proxy_buffering         off;\
    client_max_body_size    0;\
    proxy_pass              http://127.0.0.1:8082;\
  }' "$CONF"

nginx -t 2>&1 | tail -1
echo "[fix-nginx] /chatgpt-desktop/ location 已注入"

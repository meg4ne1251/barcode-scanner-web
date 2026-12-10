FROM caddy:2-alpine

COPY Caddyfile /etc/caddy/Caddyfile
COPY index.html app.js style.css /srv/
COPY vendor /srv/vendor

EXPOSE 80

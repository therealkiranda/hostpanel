# HostPanel static website - no runtime required
  root {{DOCROOT}};
  index index.html index.htm;

  location ~ /\.(?!well-known) { deny all; }
  location ~* \.(?:env|log|sql|bak|ini|sh|git|ya?ml|lock|dist|swp|conf|pem|key)$ { deny all; }
  location ~* \.(?:css|js|mjs|jpg|jpeg|png|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|pdf)$ {
    expires 30d;
    access_log off;
    try_files $uri =404;
  }
  location = / { try_files /index.html =404; }
  location / { try_files $uri $uri/ =404; }

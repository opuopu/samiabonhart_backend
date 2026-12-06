#!/bin/sh
# Apply pending database migrations, then start the server.
set -e
npx prisma migrate deploy
exec "$@"

#!/bin/sh
set -eu

echo "Running database migrations..."
prisma migrate deploy --schema prisma/schema.prisma

exec "$@"

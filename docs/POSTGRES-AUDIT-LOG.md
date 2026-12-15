# PostgreSQL audit log

The isolated `aza_app.audit_log` table records administrative and business changes for the AZA MARKET PostgreSQL migration.

## Repository API

`audit.repository.js` exposes:

- `record(event)` for a standalone audit insert.
- `recordInTransaction(tx, event)` for an audit insert using an existing transaction.
- `list({ actorUserId, action, entityType, limit })` for filtered, newest-first reads.

Prefer `recordInTransaction` for stock, order, purchase, payment, and expense mutations. The audit event then commits or rolls back with the business change, so the log cannot claim an operation succeeded when its transaction failed.

Example inside a repository transaction:

```js
const audit = createAuditRepository(database);

return database.transaction(async tx => {
  // Perform and validate the business update using tx.
  const updated = await tx.one(
    'UPDATE aza_app.products SET selling_price=$1 WHERE id=$2 RETURNING id,selling_price',
    [newPrice, productId]
  );

  await audit.recordInTransaction(tx, {
    actorUserId,
    action: 'product.price_updated',
    entityType: 'product',
    entityId: updated.id,
    details: { sellingPrice: updated.selling_price }
  });

  return updated;
});
```

## Event conventions

Use stable action names such as `product.price_updated`, `order.cancelled`, `purchase.received`, and `expense.created`. Keep `entityType` short and stable. Include only the minimum changed fields needed to explain the action.

Never store passwords, password hashes, session tokens, CSRF tokens, service-role keys, payment credentials, or unnecessary customer personal information in `details`. Do not trust actor IDs or IP addresses supplied by a browser; derive them from the authenticated server-side request context.

## Current integration status

The audit repository is covered by automated tests and is now called atomically by these isolated PostgreSQL repositories:

- Expense creation (`expense.created`).
- Purchase creation as received or draft (`purchase.received`, `purchase.draft_created`).
- Receiving a draft purchase (`purchase.received`).
- Stock reservation, release, and fulfillment (`inventory.reserved`, `inventory.released`, `inventory.fulfilled`).
- User registration, profile updates, and password changes (`user.created`, `user.profile_updated`, `user.password_changed`). Passwords and hashes are never included in audit details.
- Supplier profile creation and updates (`supplier.created`, `supplier.updated`).
- Supplier payments (`supplier.payment_recorded`).
- Order creation (`order.created`).
- Order confirmation and stock reservation (`order.confirmed`).
- Order cancellation and reservation release (`order.cancelled`).
- Order lifecycle transitions through preparation, pickup/delivery, and delivery completion (`order.status_changed`).

These PostgreSQL repositories are still not connected to the Express routes or the running SQLite application. Supplier profile creation/updates and order audit events are written inside the same transaction as each business operation; failed operations roll back their audit entries as well. The isolated baseline has not been applied to the live Supabase project. Do not expose audit listing to customers; it must be restricted to authorized administrators.

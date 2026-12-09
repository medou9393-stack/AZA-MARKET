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

The repository and isolated schema table exist and are covered by automated tests. The audit writer is not yet wired into the Express routes or business repositories, and the isolated baseline has not been applied to the live Supabase project. Do not expose audit listing to customers; it must be restricted to authorized administrators.

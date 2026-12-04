# REVIEW TEMPLATE

A feature is not complete until this review has been completed.

======================================================
ARCHITECTURE
======================================================

Review

✓ Clean Architecture preserved

✓ SOLID principles respected

✓ DDD boundaries maintained

✓ Proper separation of concerns

✓ No unnecessary coupling

✓ No duplicated business logic

======================================================
PERFORMANCE
======================================================

Review

✓ Query performance

✓ N+1 query prevention

✓ Pagination

✓ Caching strategy

✓ Background jobs where appropriate

✓ Bundle size (Frontend)

✓ Rendering performance

======================================================
SECURITY
======================================================

Review

✓ Authentication

✓ Authorization

✓ Input validation

✓ Output sanitization

✓ Secret management

✓ OWASP Top 10

✓ Audit logging

======================================================
CODE QUALITY
======================================================

Review

✓ Maintainability

✓ Readability

✓ Naming consistency

✓ Folder structure

✓ Dependency management

✓ Code smell

✓ Dead code

✓ Duplicate code

======================================================
TESTING
======================================================

Review

✓ Unit Tests

✓ Integration Tests

✓ E2E Tests (if applicable)

✓ Test Coverage

✓ Edge Cases

✓ Error Handling

======================================================
DOCUMENTATION
======================================================

Review

✓ API Documentation

✓ Architecture Documentation

✓ Business Rules

✓ Technical Decisions

✓ Claude Memory Updated

======================================================
TECHNICAL DEBT
======================================================

Review

✓ Existing technical debt

✓ Newly introduced debt

✓ Refactoring opportunities

✓ Follow-up actions documented

======================================================
MONEY AND STOCK FLOWS
======================================================

Review

✓ The guarded status write (compare-and-set) happens before any money or stock moves

✓ Side effects ride an outbox row written in the same transaction (pattern K2.3, order-service `cancel()`)

✓ A test proves that when the status write loses, no money or stock moves

✓ A replayed request (retry, double tap, lost response) moves money or stock at most once

✓ Error messages name only a cause that is certain

✓ A button or action is offered only where the server accepts it

======================================================
FINAL REVIEW
======================================================

Run

✓ Impeccable Review

✓ ECC Validation

Refactor where necessary.

Repeat review until all findings are resolved.

======================================================
COMPLETION
======================================================

A feature is complete only when

✓ Review passes

✓ Quality Gates pass

✓ Commit Rules pass

✓ Documentation updated

✓ Claude Memory updated

Only then proceed to the next milestone.
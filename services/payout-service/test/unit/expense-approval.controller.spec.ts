import { ExpenseApprovalController } from '../../src/modules/expense-approval.controller';
import { ExpenseClaimService } from '../../src/application/services/expense-claim.service';
import { AuthenticatedUser } from '@hydromart/platform';
import { ExpenseQueryDto, ReviewExpenseDto } from '../../src/modules/dto/expense-claim.dto';

describe('ExpenseApprovalController', () => {
  const expenses = {
    searchForDepot: jest.fn().mockResolvedValue({ items: [] }),
    approve: jest.fn().mockResolvedValue({ id: 'x1' }),
    reject: jest.fn().mockResolvedValue({ id: 'x1' }),
    costsByDepot: jest.fn().mockResolvedValue([]),
    approvedForDepot: jest.fn().mockResolvedValue([
      {
        id: 'c-1',
        category: 'FUEL',
        amountIdr: 30000,
        description: 'Bensin',
        reviewedAt: '2026-12-30T02:00:00.000Z',
      },
    ]),
    pendingForDepot: jest.fn().mockResolvedValue({
      items: [
        {
          id: 'c-2',
          category: 'OTHER',
          amountIdr: 9000,
          description: 'Plastik',
          courierId: 'u-1',
          createdAt: '2026-12-27T03:00:00.000Z',
        },
      ],
      truncated: false,
    }),
  };
  const controller = new ExpenseApprovalController(expenses as unknown as ExpenseClaimService);
  const user = { sub: 'reviewer-1' } as AuthenticatedUser;
  afterEach(() => jest.clearAllMocks());

  it('list maps provided depot + status filters', async () => {
    await controller.list(
      {
        depotId: 'd1',
        status: 'PENDING',
        page: 2,
        limit: 30,
      } as ExpenseQueryDto,
      user,
    );
    expect(expenses.searchForDepot).toHaveBeenCalledWith('d1', 'PENDING', 2, 30, user);
  });

  it('list falls back to null for omitted depot + status', async () => {
    await controller.list({ page: 1, limit: 20 } as ExpenseQueryDto, user);
    expect(expenses.searchForDepot).toHaveBeenCalledWith(null, null, 1, 20, user);
  });

  // CA-2-59: internal key, not `expenseApprove` — the caller is dashboard-service and it
  // holds no token for any of these depots. Splitting is the same shape hr-service uses.
  it('internalDepotCosts splits the id list, trimming blanks', async () => {
    const from = '2026-06-30T17:00:00.000Z';
    const to = '2026-07-31T17:00:00.000Z';
    await controller.internalDepotCosts({ depotIds: ' d1 , ,d2,', from, to } as never);
    expect(expenses.costsByDepot).toHaveBeenCalledWith(['d1', 'd2'], new Date(from), new Date(to));
  });

  // The body depot-service's cash-day adapter reads: its spec pins the same shape.
  it('internalApproved answers the depot claims approved in the window under "items"', async () => {
    const from = '2026-12-29T17:00:00.000Z';
    const to = '2026-12-30T17:00:00.000Z';
    await expect(controller.internalApproved({ depotId: 'd1', from, to } as never)).resolves.toEqual({
      items: [
        {
          id: 'c-1',
          category: 'FUEL',
          amountIdr: 30000,
          description: 'Bensin',
          reviewedAt: '2026-12-30T02:00:00.000Z',
        },
      ],
    });
    expect(expenses.approvedForDepot).toHaveBeenCalledWith('d1', new Date(from), new Date(to));
  });

  // The body depot-service's closing adapter reads: its spec pins the same shape.
  it('internalPending answers the depot claims still waiting under "items", and whether the list was cut', async () => {
    await expect(controller.internalPending({ depotId: 'd1' } as never)).resolves.toEqual({
      items: [
        {
          id: 'c-2',
          category: 'OTHER',
          amountIdr: 9000,
          description: 'Plastik',
          courierId: 'u-1',
          createdAt: '2026-12-27T03:00:00.000Z',
        },
      ],
      truncated: false,
    });
    expect(expenses.pendingForDepot).toHaveBeenCalledWith('d1');
  });

  it('approve delegates id + reviewer sub + note', async () => {
    await controller.approve('claim-1', user, { note: 'ok' } as ReviewExpenseDto);
    expect(expenses.approve).toHaveBeenCalledWith('claim-1', 'reviewer-1', 'ok', user);
  });

  it('reject delegates id + reviewer sub + note', async () => {
    await controller.reject('claim-1', user, { note: 'no' } as ReviewExpenseDto);
    expect(expenses.reject).toHaveBeenCalledWith('claim-1', 'reviewer-1', 'no', user);
  });
});

# Admin Panel Integration Guide

Complete guide for building an admin dashboard to manage the Salon Master Wallet System.

## Table of Contents
1. [Architecture Overview](#architecture-overview)
2. [Admin Authentication](#admin-authentication)
3. [Dashboard Layout](#dashboard-layout)
4. [Wallet Management](#wallet-management)
5. [Transaction Monitoring](#transaction-monitoring)
6. [Reconciliation Tools](#reconciliation-tools)
7. [User Management](#user-management)
8. [Analytics & Reports](#analytics--reports)
9. [Webhook Monitoring](#webhook-monitoring)
10. [System Health](#system-health)

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                    Admin Panel (React)                       │
├─────────────────────────────────────────────────────────────┤
│  Auth (JWT + Role)  │  API Client  │  React Query / State   │
├─────────────────────────────────────────────────────────────┤
│                    Admin API Endpoints                         │
│  /api/v1/admin/*  (Requires ADMIN role)                       │
└─────────────────────────────────────────────────────────────┘
```

### Admin Routes
| Route | Description |
|-------|-------------|
| `/admin` | Dashboard overview |
| `/admin/wallets` | Wallet management |
| `/admin/transactions` | Transaction monitoring |
| `/admin/reconciliation` | Reconciliation tools |
| `/admin/users` | User management |
| `/admin/analytics` | Analytics & reports |
| `/admin/webhooks` | Webhook monitoring |
| `/admin/settings` | System settings |

---

## Admin Authentication

### Role-Based Access Control
```typescript
// src/lib/auth/adminAuth.ts
import { useAuth } from '@/hooks/useAuth';

export function useAdminAuth() {
  const { user, loading } = useAuth();
  
  const isAdmin = user?.role === 'ADMIN';
  const isSuperAdmin = user?.role === 'SUPER_ADMIN'; // If you add this role
  
  const requireAdmin = () => {
    if (!isAdmin) {
      throw new Error('Admin access required');
    }
  };

  return { isAdmin, isSuperAdmin, requireAdmin, loading };
}
```

### Protected Admin Route Component
```tsx
// src/components/AdminRoute.tsx
import { Navigate, Outlet } from 'react-router-dom';
import { useAdminAuth } from '@/lib/auth/adminAuth';

export function AdminRoute() {
  const { isAdmin, loading } = useAdminAuth();

  if (loading) {
    return <div className="min-h-screen flex items-center justify-center">Loading...</div>;
  }

  if (!isAdmin) {
    return <Navigate to="/unauthorized" replace />;
  }

  return <Outlet />;
}
```

### Router Setup
```tsx
// src/routes/adminRoutes.tsx
import { createBrowserRouter } from 'react-router-dom';
import { AdminRoute } from '@/components/AdminRoute';
import { AdminLayout } from '@/layouts/AdminLayout';
import { Dashboard } from '@/pages/admin/Dashboard';
import { Wallets } from '@/pages/admin/Wallets';
import { Transactions } from '@/pages/admin/Transactions';
import { Reconciliation } from '@/pages/admin/Reconciliation';
import { Users } from '@/pages/admin/Users';
import { Analytics } from '@/pages/admin/Analytics';
import { Webhooks } from '@/pages/admin/Webhooks';
import { Settings } from '@/pages/admin/Settings';

export const adminRouter = createBrowserRouter([
  {
    path: '/admin',
    element: (
      <AdminRoute>
        <AdminLayout />
      </AdminRoute>
    ),
    children: [
      { index: true, element: <Dashboard /> },
      { path: 'wallets', element: <Wallets /> },
      { path: 'transactions', element: <Transactions /> },
      { path: 'reconciliation', element: <Reconciliation /> },
      { path: 'users', element: <Users /> },
      { path: 'analytics', element: <Analytics /> },
      { path: 'webhooks', element: <Webhooks /> },
      { path: 'settings', element: <Settings /> },
    ],
  },
]);
```

---

## Dashboard Layout

### Admin Layout Component
```tsx
// src/layouts/AdminLayout.tsx
import { Outlet, NavLink, useLocation } from 'react-router-dom';
import { useAdminAuth } from '@/lib/auth/adminAuth';

const navigation = [
  { name: 'Dashboard', href: '/admin', icon: '📊' },
  { name: 'Wallets', href: '/admin/wallets', icon: '👛' },
  { name: 'Transactions', href: '/admin/transactions', icon: '📜' },
  { name: 'Reconciliation', href: '/admin/reconciliation', icon: '🔍' },
  { name: 'Users', href: '/admin/users', icon: '👥' },
  { name: 'Analytics', href: '/admin/analytics', icon: '📈' },
  { name: 'Webhooks', href: '/admin/webhooks', icon: '🔗' },
  { name: 'Settings', href: '/admin/settings', icon: '⚙️' },
];

export function AdminLayout() {
  const location = useLocation();
  const { user, logout } = useAdminAuth();

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Sidebar */}
      <aside className="fixed inset-y-0 left-0 z-50 w-64 bg-white shadow-lg transform transition-transform duration-300">
        <div className="flex flex-col h-full">
          {/* Logo */}
          <div className="flex items-center justify-between h-16 px-6 border-b border-gray-200">
            <h1 className="text-xl font-bold text-indigo-600">Salon Master</h1>
            <span className="text-xs text-gray-500">Admin</span>
          </div>

          {/* Navigation */}
          <nav className="flex-1 px-4 py-4 space-y-1 overflow-y-auto">
            {navigation.map((item) => {
              const isActive = location.pathname.startsWith(item.href);
              return (
                <NavLink
                  key={item.name}
                  to={item.href}
                  className={`flex items-center gap-3 px-4 py-3 rounded-lg text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-indigo-50 text-indigo-700'
                      : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'
                  }`}
                >
                  <span className="text-lg">{item.icon}</span>
                  {item.name}
                </NavLink>
              );
            })}
          </nav>

          {/* User Menu */}
          <div className="p-4 border-t border-gray-200">
            <div className="flex items-center gap-3 px-3 py-2">
              <div className="w-8 h-8 rounded-full bg-indigo-100 flex items-center justify-center">
                <span className="text-indigo-700 font-medium text-sm">
                  {user?.name?.charAt(0).toUpperCase() || 'A'}
                </span>
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-900 truncate">{user?.name}</p>
                <p className="text-xs text-gray-500 truncate">{user?.email}</p>
              </div>
              <button
                onClick={logout}
                className="text-sm text-gray-500 hover:text-gray-700"
              >
                Logout
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="lg:pl-64">
        <header className="sticky top-0 z-40 bg-white border-b border-gray-200">
          <div className="px-6 py-4">
            <h2 className="text-2xl font-bold text-gray-900">
              {navigation.find(n => location.pathname.startsWith(n.href))?.name || 'Admin'}
            </h2>
          </div>
        </header>

        <main className="p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
```

---

## Wallet Management

### Wallet List Page
```tsx
// src/pages/admin/Wallets.tsx
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { adminApi, Wallet } from '@/features/admin/adminApi';
import { formatCurrency, formatDate, getStatusBadge } from '@/lib/utils';

export function Wallets() {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'FROZEN' | 'CLOSED'>('ALL');
  const [page, setPage] = useState(1);
  const queryClient = useQueryClient();

  const { data, isLoading, error } = useQuery({
    queryKey: ['admin', 'wallets', { search, statusFilter, page }],
    queryFn: () => adminApi.getWallets({ search, statusFilter, page }),
    placeholderData: (prev) => prev,
  });

  const updateStatus = useMutation({
    mutationFn: ({ walletId, status }: { walletId: string; status: 'ACTIVE' | 'FROZEN' | 'CLOSED' }) =>
      adminApi.updateWalletStatus(walletId, status),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'wallets'] });
    },
  });

  const wallets = data?.data || [];
  const totalPages = data?.totalPages || 1;

  if (isLoading && wallets.length === 0) return <LoadingTable rows={5} cols={7} />;
  if (error) return <ErrorMessage error={error as Error} />;

  return (
    <div className="space-y-6">
      {/* Filters */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <div className="flex flex-col md:flex-row gap-4">
          <div className="relative flex-1 max-w-md">
            <input
              type="text"
              placeholder="Search by user ID, email, name..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full px-4 py-2 pl-10 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
            />
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as any)}
            className="px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
          >
            <option value="ALL">All Statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="FROZEN">Frozen</option>
            <option value="CLOSED">Closed</option>
          </select>
        </div>
      </div>

      {/* Wallet Table */}
      <div className="bg-white rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-gray-50">
              <tr className="text-left text-sm text-gray-500 border-b">
                <th className="pb-3 px-6 font-semibold">User</th>
                <th className="pb-3 px-6 font-semibold">Wallet ID</th>
                <th className="pb-3 px-6 font-semibold">Balance</th>
                <th className="pb-3 px-6 font-semibold">Held</th>
                <th className="pb-3 px-6 font-semibold">Status</th>
                <th className="pb-3 px-6 font-semibold">Last Active</th>
                <th className="pb-3 px-6 font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {wallets.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-6 py-12 text-center text-gray-500">No wallets found</td>
                </tr>
              ) : (
                wallets.map((wallet: Wallet) => (
                  <tr key={wallet._id} className="hover:bg-gray-50">
                    <td className="py-4 px-6">
                      <div>
                        <p className="font-medium text-gray-900">{wallet.userId?.name || 'N/A'}</p>
                        <p className="text-sm text-gray-500">{wallet.userId?.email}</p>
                      </div>
                    </td>
                    <td className="py-4 px-6 text-sm font-mono text-gray-500">{wallet._id.slice(-12)}</td>
                    <td className="py-4 px-6 font-medium text-gray-900">{formatCurrency(wallet.balance)}</td>
                    <td className="py-4 px-6 text-sm text-gray-500">{formatCurrency(wallet.heldBalance)}</td>
                    <td className="py-4 px-6">{getStatusBadge(wallet.status)}</td>
                    <td className="py-4 px-6 text-sm text-gray-500">{formatDate(wallet.updatedAt)}</td>
                    <td className="py-4 px-6">
                      <div className="flex items-center gap-2">
                        {wallet.status !== 'CLOSED' && (
                          <>
                            {wallet.status === 'ACTIVE' ? (
                              <button
                                onClick={() => updateStatus.mutate({ walletId: wallet._id, status: 'FROZEN' })}
                                disabled={updateStatus.isPending}
                                className="px-3 py-1 text-xs bg-yellow-100 text-yellow-700 rounded hover:bg-yellow-200 disabled:opacity-50"
                              >
                                Freeze
                              </button>
                            ) : (
                              <button
                                onClick={() => updateStatus.mutate({ walletId: wallet._id, status: 'ACTIVE' })}
                                disabled={updateStatus.isPending}
                                className="px-3 py-1 text-xs bg-green-100 text-green-700 rounded hover:bg-green-200 disabled:opacity-50"
                              >
                                Unfreeze
                              </button>
                            )}
                            <button
                              onClick={() => updateStatus.mutate({ walletId: wallet._id, status: 'CLOSED' })}
                              disabled={updateStatus.isPending}
                              className="px-3 py-1 text-xs bg-red-100 text-red-700 rounded hover:bg-red-200 disabled:opacity-50"
                            >
                              Close
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => window.open(`/admin/wallets/${wallet._id}`, '_blank')}
                          className="px-3 py-1 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200"
                        >
                          View
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between">
            <p className="text-sm text-gray-500">
              Page {page} of {totalPages} ({data?.total} wallets)
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={page === 1}
                className="px-3 py-1 border border-gray-300 rounded disabled:opacity-50"
              >
                Previous
              </button>
              <button
                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                className="px-3 py-1 border border-gray-300 rounded disabled:opacity-50"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
```

### Wallet Detail Modal
```tsx
// src/components/admin/WalletDetailModal.tsx
import { useQuery } from '@tanstack/react-query';
import { adminApi, Wallet, Transaction } from '@/features/admin/adminApi';
import { formatCurrency, formatDate, getTransactionTypeLabel } from '@/lib/utils';

interface Props {
  walletId: string;
  onClose: () => void;
}

export function WalletDetailModal({ walletId, onClose }: Props) {
  const { data: wallet } = useQuery({
    queryKey: ['admin', 'wallet', walletId],
    queryFn: () => adminApi.getWallet(walletId),
    enabled: !!walletId,
  });

  const { data: transactions } = useQuery({
    queryKey: ['admin', 'wallet-transactions', walletId],
    queryFn: () => adminApi.getWalletTransactions(walletId),
    enabled: !!walletId,
  });

  if (!wallet) return <div>Loading...</div>;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-2xl max-w-4xl w-full max-h-[90vh] overflow-hidden flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-6 border-b border-gray-200">
          <div>
            <h2 className="text-xl font-bold text-gray-900">Wallet Details</h2>
            <p className="text-sm text-gray-500">{wallet._id}</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-2xl">×</button>
        </div>

        {/* Summary Cards */}
        <div className="p-6 border-b border-gray-200 grid grid-cols-3 gap-4 bg-gray-50">
          <div className="bg-white p-4 rounded-lg shadow-sm">
            <p className="text-sm text-gray-500">Available Balance</p>
            <p className="text-2xl font-bold text-gray-900">{formatCurrency(wallet.balance)}</p>
          </div>
          <div className="bg-white p-4 rounded-lg shadow-sm">
            <p className="text-sm text-gray-500">Held Balance</p>
            <p className="text-2xl font-bold text-yellow-600">{formatCurrency(wallet.heldBalance)}</p>
          </div>
          <div className="bg-white p-4 rounded-lg shadow-sm">
            <p className="text-sm text-gray-500">Total Balance</p>
            <p className="text-2xl font-bold text-indigo-600">{formatCurrency(wallet.balance + wallet.heldBalance)}</p>
          </div>
        </div>

        {/* User Info */}
        <div className="p-6 border-b border-gray-200">
          <h3 className="font-semibold mb-4">User Information</h3>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
            <div><p className="text-gray-500">Name</p><p className="font-medium">{wallet.userId?.name}</p></div>
            <div><p className="text-gray-500">Email</p><p className="font-medium">{wallet.userId?.email}</p></div>
            <div><p className="text-gray-500">Phone</p><p className="font-medium">{wallet.userId?.phone}</p></div>
            <div><p className="text-gray-500">Status</p><p className="font-medium">{getStatusBadge(wallet.status)}</p></div>
          </div>
        </div>

        {/* Transactions */}
        <div className="flex-1 overflow-y-auto p-6">
          <h3 className="font-semibold mb-4">Recent Transactions</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 border-b">
                  <th className="pb-2">Date</th>
                  <th className="pb-2">Type</th>
                  <th className="pb-2">Amount</th>
                  <th className="pb-2">Status</th>
                  <th className="pb-2">Reference</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {transactions?.data?.map((txn: Transaction) => (
                  <tr key={txn._id} className="hover:bg-gray-50">
                    <td className="py-2">{formatDate(txn.createdAt)}</td>
                    <td className="py-2">{getTransactionTypeLabel(txn.type)}</td>
                    <td className="py-2 font-medium">{formatCurrency(txn.amount)}</td>
                    <td className="py-2">{getStatusBadge(txn.status)}</td>
                    <td className="py-2 text-gray-500">{txn.referenceType}: {txn.referenceId?.slice(-8)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
```

---

## Transaction Monitoring

### Transaction List with Advanced Filters
```tsx
// src/pages/admin/Transactions.tsx
import { useState, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { adminApi, Transaction } from '@/features/admin/adminApi';
import { formatCurrency, formatDate, getTransactionTypeLabel, getTransactionStatusColor } from '@/lib/utils';

const TRANSACTION_TYPES = [
  'TOPUP', 'DEBIT', 'CREDIT', 'TRANSFER', 'REFUND', 'REVERSAL', 'HOLD', 'RELEASE', 'CAPTURE'
];

const STATUSES = [
  'INITIATED', 'PENDING', 'SUCCESS', 'FAILED', 'REVERSED', 'PARTIALLY_REFUNDED', 'REFUNDED'
];

export function Transactions() {
  const [filters, setFilters] = useState({
    type: 'ALL',
    status: 'ALL',
    dateFrom: '',
    dateTo: '',
    minAmount: '',
    maxAmount: '',
    search: '',
  });

  const { data, isLoading } = useQuery({
    queryKey: ['admin', 'transactions', filters],
    queryFn: () => adminApi.getTransactions(filters),
    placeholderData: (prev) => prev,
  });

  const transactions = data?.data || [];

  const handleFilterChange = (key: string, value: string) => {
    setFilters(prev => ({ ...prev, [key]: value }));
  };

  return (
    <div className="space-y-6">
      {/* Filter Panel */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <div className="flex flex-wrap gap-4">
          {/* Search */}
          <div className="relative flex-1 min-w-[200px]">
            <input
              type="text"
              placeholder="Search TXN ID, User ID, Reference..."
              value={filters.search}
              onChange={(e) => handleFilterChange('search', e.target.value)}
              className="w-full px-4 py-2 pl-10 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500"
            />
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>

          {/* Type Filter */}
          <select
            value={filters.type}
            onChange={(e) => handleFilterChange('type', e.target.value)}
            className="px-4 py-2 border border-gray-300 rounded-lg min-w-[150px]"
          >
            <option value="ALL">All Types</option>
            {TRANSACTION_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select>

          {/* Status Filter */}
          <select
            value={filters.status}
            onChange={(e) => handleFilterChange('status', e.target.value)}
            className="px-4 py-2 border border-gray-300 rounded-lg min-w-[150px]"
          >
            <option value="ALL">All Statuses</option>
            {STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>

          {/* Date Range */}
          <div className="flex gap-2">
            <input
              type="date"
              value={filters.dateFrom}
              onChange={(e) => handleFilterChange('dateFrom', e.target.value)}
              className="px-4 py-2 border border-gray-300 rounded-lg"
            />
            <span className="self-center text-gray-400">to</span>
            <input
              type="date"
              value={filters.dateTo}
              onChange={(e) => handleFilterChange('dateTo', e.target.value)}
              className="px-4 py-2 border border-gray-300 rounded-lg"
            />
          </div>

          {/* Amount Range */}
          <div className="flex gap-2">
            <input
              type="number"
              placeholder="Min ₹"
              value={filters.minAmount}
              onChange={(e) => handleFilterChange('minAmount', e.target.value)}
              className="px-4 py-2 border border-gray-300 rounded-lg w-32"
              step="0.01"
            />
            <span className="self-center text-gray-400">-</span>
            <input
              type="number"
              placeholder="Max ₹"
              value={filters.maxAmount}
              onChange={(e) => handleFilterChange('maxAmount', e.target.value)}
              className="px-4 py-2 border border-gray-300 rounded-lg w-32"
              step="0.01"
            />
          </div>

          <button
            onClick={() => setFilters({ type: 'ALL', status: 'ALL', dateFrom: '', dateTo: '', minAmount: '', maxAmount: '', search: '' })}
            className="px-4 py-2 text-gray-600 hover:text-gray-900 text-sm"
          >
            Clear Filters
          </button>
        </div>
      </div>

      {/* Transactions Table */}
      <div className="bg-white rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-gray-50 sticky top-0">
              <tr className="text-left text-sm text-gray-500 border-b">
                <th className="pb-3 px-6 font-semibold">TXN ID</th>
                <th className="pb-3 px-6 font-semibold">User</th>
                <th className="pb-3 px-6 font-semibold">Type</th>
                <th className="pb-3 px-6 font-semibold">Amount</th>
                <th className="pb-3 px-6 font-semibold">Status</th>
                <th className="pb-3 px-6 font-semibold">Reference</th>
                <th className="pb-3 px-6 font-semibold">Date</th>
                <th className="pb-3 px-6 font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {transactions.length === 0 ? (
                <tr><td colSpan={8} className="px-6 py-12 text-center text-gray-500">No transactions found</td></tr>
              ) : (
                transactions.map((txn: Transaction) => (
                  <tr key={txn._id} className="hover:bg-gray-50">
                    <td className="py-4 px-6 text-sm font-mono text-gray-500">{txn.txnId?.slice(0, 12)}...</td>
                    <td className="py-4 px-6">
                      <p className="font-medium text-gray-900">{txn.userId?.name || 'N/A'}</p>
                      <p className="text-sm text-gray-500">{txn.userId?._id?.slice(-8)}</p>
                    </td>
                    <td className="py-4 px-6">
                      <span className="inline-flex px-2 py-1 text-xs bg-blue-100 text-blue-700 rounded">
                        {getTransactionTypeLabel(txn.type)}
                      </span>
                    </td>
                    <td className="py-4 px-6 font-medium text-gray-900">{formatCurrency(txn.amount)}</td>
                    <td className="py-4 px-6">
                      <span className={`inline-flex px-2 py-1 text-xs rounded-full ${getTransactionStatusColor(txn.status)}`}>
                        {txn.status}
                      </span>
                    </td>
                    <td className="py-4 px-6 text-sm text-gray-500">
                      {txn.referenceType}: {txn.referenceId?.slice(-12) || 'N/A'}
                    </td>
                    <td className="py-4 px-6 text-sm text-gray-500">{formatDate(txn.createdAt)}</td>
                    <td className="py-4 px-6">
                      <button
                        onClick={() => openTransactionDetail(txn._id)}
                        className="text-indigo-600 hover:text-indigo-800 text-sm font-medium"
                      >
                        View
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between">
          <p className="text-sm text-gray-500">
            Showing {transactions.length} of {data?.total || 0} transactions
          </p>
          <div className="flex gap-2">
            {/* Pagination controls */}
          </div>
        </div>
      </div>
    </div>
  );
}

function openTransactionDetail(txnId: string) {
  window.open(`/admin/transactions/${txnId}`, '_blank');
}
```

---

## Reconciliation Tools

### Reconciliation Dashboard
```tsx
// src/pages/admin/Reconciliation.tsx
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { adminApi, ReconcileResult } from '@/features/admin/adminApi';
import { formatCurrency, formatDate } from '@/lib/utils';

export function Reconciliation() {
  const [walletId, setWalletId] = useState('');
  const [results, setResults] = useState<ReconcileResult | null>(null);
  const queryClient = useQueryClient();

  const reconcileMutation = useMutation({
    mutationFn: (id: string) => adminApi.reconcileWallet(id),
    onSuccess: (data) => {
      setResults(data);
      queryClient.invalidateQueries({ queryKey: ['admin', 'wallets'] });
    },
  });

  const bulkReconcile = useMutation({
    mutationFn: () => adminApi.bulkReconcile(),
    onSuccess: (data) => {
      alert(`Bulk reconciliation complete. ${data.mismatchedCount} mismatches found.`);
    },
  });

  const handleReconcile = (id: string) => {
    setWalletId(id);
    reconcileMutation.mutate(id);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Reconciliation Tools</h1>
          <p className="text-gray-500">Verify wallet balances against ledger entries</p>
        </div>
        <button
          onClick={() => bulkReconcile.mutate()}
          disabled={bulkReconcile.isPending}
          className="px-6 py-3 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 flex items-center gap-2"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
          </svg>
          Run Bulk Reconciliation
        </button>
      </div>

      {/* Single Wallet Reconcile */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <h2 className="text-lg font-semibold mb-4">Reconcile Single Wallet</h2>
        <div className="flex gap-4 max-w-md">
          <input
            type="text"
            placeholder="Enter Wallet ID"
            value={walletId}
            onChange={(e) => setWalletId(e.target.value)}
            className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500"
          />
          <button
            onClick={() => handleReconcile(walletId)}
            disabled={reconcileMutation.isPending || !walletId}
            className="px-6 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50"
          >
            {reconcileMutation.isPending ? 'Reconciling...' : 'Reconcile'}
          </button>
        </div>

        {/* Results */}
        {results && (
          <div className={`mt-6 p-4 rounded-lg ${results.difference === 0 ? 'bg-green-50' : 'bg-red-50'}`}>
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-semibold">Reconciliation Result</h3>
              <span className={`px-3 py-1 rounded-full text-sm ${results.difference === 0 ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                {results.difference === 0 ? 'BALANCED' : 'MISMATCH DETECTED'}
              </span>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
              <div className="bg-white p-3 rounded">
                <p className="text-gray-500">Calculated Balance</p>
                <p className="font-mono font-semibold text-lg">{formatCurrency(results.calculatedBalance)}</p>
              </div>
              <div className="bg-white p-3 rounded">
                <p className="text-gray-500">Wallet Balance</p>
                <p className="font-mono font-semibold text-lg">{formatCurrency(results.walletBalance)}</p>
              </div>
              <div className="bg-white p-3 rounded">
                <p className="text-gray-500">Difference</p>
                <p className="font-mono font-semibold text-lg text-red-600">{formatCurrency(results.difference)}</p>
              </div>
              <div className="bg-white p-3 rounded">
                <p className="text-gray-500">Entries Count</p>
                <p className="font-mono font-semibold text-lg">{results.entryCount}</p>
              </div>
              <div className="bg-white p-3 rounded col-span-2 md:col-span-4">
                <p className="text-gray-500">Total Credits</p>
                <p className="font-mono font-semibold text-lg text-green-600">{formatCurrency(results.totalCredits)}</p>
              </div>
              <div className="bg-white p-3 rounded col-span-2 md:col-span-4">
                <p className="text-gray-500">Total Debits</p>
                <p className="font-mono font-semibold text-lg text-red-600">{formatCurrency(results.totalDebits)}</p>
              </div>
            </div>

            {results.difference !== 0 && (
              <div className="mt-4 p-3 bg-red-100 rounded text-sm text-red-700">
                ⚠️ Balance mismatch detected. Investigate ledger entries for this wallet.
              </div>
            )}
          </div>
        )}
      </div>

      {/* Recent Reconciliation History */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <h2 className="text-lg font-semibold mb-4">Reconciliation History</h2>
        <ReconciliationHistoryTable />
      </div>
    </div>
  );
}

function ReconciliationHistoryTable() {
  // Implementation for history table
  return <div className="text-gray-500 text-center py-8">History table implementation</div>;
}
```

---

## User Management

### User List with Wallet Info
```tsx
// src/pages/admin/Users.tsx
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { adminApi, User } from '@/features/admin/adminApi';
import { formatDate, getStatusBadge } from '@/lib/utils';

export function Users() {
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<'ALL' | 'USER' | 'ADMIN'>('ALL');
  const queryClient = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['admin', 'users', { search, roleFilter }],
    queryFn: () => adminApi.getUsers({ search, roleFilter }),
    placeholderData: (prev) => prev,
  });

  const updateRole = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: 'USER' | 'ADMIN' }) =>
      adminApi.updateUserRole(userId, role),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin', 'users'] }),
  });

  const toggleWhatsApp = useMutation({
    mutationFn: ({ userId, optIn }: { userId: string; optIn: boolean }) =>
      adminApi.toggleWhatsAppOptIn(userId, optIn),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin', 'users'] }),
  });

  const users = data?.data || [];

  return (
    <div className="space-y-6">
      {/* Filters */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <div className="flex flex-col md:flex-row gap-4">
          <div className="relative flex-1 max-w-md">
            <input
              type="text"
              placeholder="Search by name, email, phone..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full px-4 py-2 pl-10 border border-gray-300 rounded-lg"
            />
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>
          <select
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as any)}
            className="px-4 py-2 border border-gray-300 rounded-lg"
          >
            <option value="ALL">All Roles</option>
            <option value="USER">User</option>
            <option value="ADMIN">Admin</option>
          </select>
        </div>
      </div>

      {/* Users Table */}
      <div className="bg-white rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-gray-50">
              <tr className="text-left text-sm text-gray-500 border-b">
                <th className="pb-3 px-6 font-semibold">User</th>
                <th className="pb-3 px-6 font-semibold">Contact</th>
                <th className="pb-3 px-6 font-semibold">Role</th>
                <th className="pb-3 px-6 font-semibold">WhatsApp</th>
                <th className="pb-3 px-6 font-semibold">Wallet</th>
                <th className="pb-3 px-6 font-semibold">Joined</th>
                <th className="pb-3 px-6 font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {users.map((user: User) => (
                <tr key={user._id} className="hover:bg-gray-50">
                  <td className="py-4 px-6">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-full bg-indigo-100 flex items-center justify-center">
                        <span className="text-indigo-700 font-medium">{user.name?.charAt(0).toUpperCase()}</span>
                      </div>
                      <div>
                        <p className="font-medium text-gray-900">{user.name}</p>
                        <p className="text-sm text-gray-500">{user._id.slice(-8)}</p>
                      </div>
                    </div>
                  </td>
                  <td className="py-4 px-6">
                    <p className="text-sm text-gray-900">{user.email}</p>
                    <p className="text-sm text-gray-500">{user.phone}</p>
                  </td>
                  <td className="py-4 px-6">
                    <select
                      value={user.role}
                      onChange={(e) => updateRole.mutate({ userId: user._id, role: e.target.value })}
                      disabled={updateRole.isPending}
                      className="px-2 py-1 text-sm border border-gray-300 rounded bg-white"
                    >
                      <option value="USER">User</option>
                      <option value="ADMIN">Admin</option>
                    </select>
                  </td>
                  <td className="py-4 px-6">
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={user.whatsappOptIn}
                        onChange={(e) => toggleWhatsApp.mutate({ userId: user._id, optIn: e.target.checked })}
                        disabled={toggleWhatsApp.isPending}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none peer-focus:ring-4 peer-focus:ring-indigo-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-indigo-600"></div>
                    </label>
                  </td>
                  <td className="py-4 px-6">
                    {user.wallet ? (
                      <div>
                        <p className="font-medium">{formatCurrency(user.wallet.balance)}</p>
                        <p className="text-sm text-gray-500">{getStatusBadge(user.wallet.status)}</p>
                      </div>
                    ) : (
                      <span className="text-gray-400">No wallet</span>
                    )}
                  </td>
                  <td className="py-4 px-6 text-sm text-gray-500">{formatDate(user.createdAt)}</td>
                  <td className="py-4 px-6">
                    <button className="text-indigo-600 hover:text-indigo-800 text-sm font-medium">View</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
```

---

## Analytics & Reports

### Analytics Dashboard
```tsx
// src/pages/admin/Analytics.tsx
import { useQuery } from '@tanstack/react-query';
import { adminApi } from '@/features/admin/adminApi';
import { formatCurrency, formatNumber } from '@/lib/utils';
import { MetricCard } from '@/components/admin/MetricCard';
import { ChartContainer } from '@/components/admin/ChartContainer';

export function Analytics() {
  const { data: overview } = useQuery({
    queryKey: ['admin', 'analytics', 'overview'],
    queryFn: () => adminApi.getAnalyticsOverview(),
  });

  const { data: volumeData } = useQuery({
    queryKey: ['admin', 'analytics', 'volume'],
    queryFn: () => adminApi.getTransactionVolume(),
  });

  const { data: topUsers } = useQuery({
    queryKey: ['admin', 'analytics', 'top-users'],
    queryFn: () => adminApi.getTopUsers(),
  });

  return (
    <div className="space-y-6">
      {/* Key Metrics */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        <MetricCard
          title="Total Wallets"
          value={overview?.totalWallets ? formatNumber(overview.totalWallets) : '—'}
          change={overview?.walletsGrowth}
          icon="👛"
        />
        <MetricCard
          title="Total Balance"
          value={overview?.totalBalance ? formatCurrency(overview.totalBalance) : '—'}
          change={overview?.balanceGrowth}
          icon="💰"
        />
        <MetricCard
          title="Transactions (24h)"
          value={overview?.transactions24h ? formatNumber(overview.transactions24h) : '—'}
          change={overview?.txnGrowth}
          icon="📜"
        />
        <MetricCard
          title="Revenue (24h)"
          value={overview?.revenue24h ? formatCurrency(overview.revenue24h) : '—'}
          change={overview?.revenueGrowth}
          icon="📈"
        />
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <ChartContainer title="Transaction Volume (7 days)" height={300}>
          {/* Chart implementation - use Recharts, Chart.js, etc. */}
          <TransactionVolumeChart data={volumeData} />
        </ChartContainer>
        <ChartContainer title="Transaction Types Distribution" height={300}>
          <TransactionTypeChart data={volumeData?.byType} />
        </ChartContainer>
        <ChartContainer title="Top Users by Volume" height={300}>
          <TopUsersChart data={topUsers} />
        </ChartContainer>
        <ChartContainer title="Success Rate Trend" height={300}>
          <SuccessRateChart data={volumeData?.successRate} />
        </ChartContainer>
      </div>

      {/* Reports */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <h2 className="text-lg font-semibold mb-4">Generate Reports</h2>
        <div className="flex flex-wrap gap-4">
          <ReportButton label="Daily Transaction Report" onClick={() => generateReport('daily')} />
          <ReportButton label="Wallet Balance Report" onClick={() => generateReport('wallets')} />
          <ReportButton label="Reconciliation Report" onClick={() => generateReport('reconciliation')} />
          <ReportButton label="User Activity Report" onClick={() => generateReport('users')} />
        </div>
      </div>
    </div>
  );
}

function generateReport(type: string) {
  window.open(`/api/v1/admin/reports/${type}?format=csv`, '_blank');
}
```

---

## Webhook Monitoring

### Webhook Dashboard
```tsx
// src/pages/admin/Webhooks.tsx
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { adminApi } from '@/features/admin/adminApi';
import { formatDate, getStatusBadge } from '@/lib/utils';

export function Webhooks() {
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'SUCCESS' | 'FAILED' | 'PENDING'>('ALL');

  const { data, isLoading } = useQuery({
    queryKey: ['admin', 'webhooks', { status: statusFilter }],
    queryFn: () => adminApi.getWebhookEvents({ status: statusFilter }),
    placeholderData: (prev) => prev,
  });

  const events = data?.data || [];

  return (
    <div className="space-y-6">
      {/* Filters */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <div className="flex gap-4">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as any)}
            className="px-4 py-2 border border-gray-300 rounded-lg"
          >
            <option value="ALL">All Statuses</option>
            <option value="SUCCESS">Success</option>
            <option value="FAILED">Failed</option>
            <option value="PENDING">Pending</option>
          </select>
          <button className="px-4 py-2 text-gray-600 hover:text-gray-900 text-sm">Retry Failed</button>
        </div>
      </div>

      {/* Webhook Events Table */}
      <div className="bg-white rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-gray-50 sticky top-0">
              <tr className="text-left text-sm text-gray-500 border-b">
                <th className="pb-3 px-6 font-semibold">Event ID</th>
                <th className="pb-3 px-6 font-semibold">Type</th>
                <th className="pb-3 px-6 font-semibold">Source</th>
                <th className="pb-3 px-6 font-semibold">Status</th>
                <th className="pb-3 px-6 font-semibold">Attempts</th>
                <th className="pb-3 px-6 font-semibold">Last Attempt</th>
                <th className="pb-3 px-6 font-semibold">Created</th>
                <th className="pb-3 px-6 font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {events.map((event: any) => (
                <tr key={event._id} className="hover:bg-gray-50">
                  <td className="py-4 px-6 text-sm font-mono text-gray-500">{event._id.slice(-12)}</td>
                  <td className="py-4 px-6">
                    <span className="inline-flex px-2 py-1 text-xs bg-blue-100 text-blue-700 rounded">
                      {event.eventType}
                    </span>
                  </td>
                  <td className="py-4 px-6 text-sm text-gray-900">{event.source}</td>
                  <td className="py-4 px-6">{getStatusBadge(event.status)}</td>
                  <td className="py-4 px-6 text-sm text-gray-500">{event.attempts}/{event.maxAttempts}</td>
                  <td className="py-4 px-6 text-sm text-gray-500">
                    {event.lastAttempt ? formatDate(event.lastAttempt) : 'Never'}
                  </td>
                  <td className="py-4 px-6 text-sm text-gray-500">{formatDate(event.createdAt)}</td>
                  <td className="py-4 px-6">
                    <button
                      onClick={() => openEventDetail(event._id)}
                      className="text-indigo-600 hover:text-indigo-800 text-sm font-medium"
                    >
                      View
                    </button>
                    {event.status === 'FAILED' && (
                      <button
                        onClick={() => retryEvent(event._id)}
                        className="ml-2 text-green-600 hover:text-green-800 text-sm font-medium"
                      >
                        Retry
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function openEventDetail(eventId: string) {
  window.open(`/admin/webhooks/${eventId}`, '_blank');
}

function retryEvent(eventId: string) {
  // Implementation
}
```

---

## System Health

### Health Monitoring Page
```tsx
// src/pages/admin/Settings.tsx
import { useQuery } from '@tanstack/react-query';
import { adminApi } from '@/features/admin/adminApi';

export function Settings() {
  const { data: health } = useQuery({
    queryKey: ['admin', 'health'],
    queryFn: () => adminApi.getSystemHealth(),
    refetchInterval: 30000, // Refetch every 30 seconds
  });

  const { data: config } = useQuery({
    queryKey: ['admin', 'config'],
    queryFn: () => adminApi.getSystemConfig(),
  });

  return (
    <div className="space-y-6">
      {/* System Health */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <h2 className="text-lg font-semibold mb-6">System Health</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <HealthCard
            title="Database"
            status={health?.database?.status || 'unknown'}
            latency={health?.database?.latency}
            details={health?.database?.details}
          />
          <HealthCard
            title="Razorpay"
            status={health?.razorpay?.status || 'unknown'}
            latency={health?.razorpay?.latency}
            details={health?.razorpay?.details}
          />
          <HealthCard
            title="Email Service"
            status={health?.email?.status || 'unknown'}
            latency={health?.email?.latency}
            details={health?.email?.details}
          />
          <HealthCard
            title="WhatsApp"
            status={health?.whatsapp?.status || 'unknown'}
            latency={health?.whatsapp?.latency}
            details={health?.whatsapp?.details}
          />
          <HealthCard
            title="Background Jobs"
            status={health?.jobs?.status || 'unknown'}
            latency={health?.jobs?.latency}
            details={health?.jobs?.details}
          />
          <HealthCard
            title="Outbox Queue"
            status={health?.outbox?.status || 'unknown'}
            latency={health?.outbox?.latency}
            details={health?.outbox?.details}
          />
        </div>
      </div>

      {/* Configuration */}
      <div className="bg-white rounded-xl shadow-sm p-6">
        <h2 className="text-lg font-semibold mb-6">System Configuration</h2>
        <div className="space-y-4">
          {config && Object.entries(config).map(([key, value]) => (
            <div key={key} className="flex items-center justify-between p-4 bg-gray-50 rounded-lg">
              <div>
                <p className="font-medium text-gray-900">{formatConfigKey(key)}</p>
                <p className="text-sm text-gray-500">{getConfigDescription(key)}</p>
              </div>
              <code className="bg-white px-3 py-1 rounded text-sm font-mono">{JSON.stringify(value)}</code>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function formatConfigKey(key: string): string {
  return key.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function getConfigDescription(key: string): string {
  const descriptions: Record<string, string> = {
    daily_max_limit: 'Maximum daily transaction limit per wallet',
    per_txn_max_limit: 'Maximum per-transaction limit',
    max_balance: 'Maximum wallet balance allowed',
    hold_expiry_minutes: 'Minutes before hold expires automatically',
    reconciliation_schedule: 'Cron schedule for daily reconciliation',
    outbox_process_interval: 'Interval for processing outbox notifications',
  };
  return descriptions[key] || 'System configuration value';
}

function HealthCard({ title, status, latency, details }: any) {
  const statusColors = {
    healthy: 'bg-green-100 text-green-700',
    degraded: 'bg-yellow-100 text-yellow-700',
    unhealthy: 'bg-red-100 text-red-700',
    unknown: 'bg-gray-100 text-gray-700',
  };

  return (
    <div className="p-4 bg-gray-50 rounded-lg border">
      <div className="flex items-center justify-between mb-2">
        <h3 className="font-medium text-gray-900">{title}</h3>
        <span className={`px-2 py-1 text-xs rounded-full ${statusColors[status as keyof typeof statusColors] || statusColors.unknown}`}>
          {status}
        </span>
      </div>
      {latency && <p className="text-sm text-gray-500">Latency: {latency}ms</p>}
      {details && <p className="text-sm text-gray-500 mt-1">{details}</p>}
    </div>
  );
}
```

---

## Admin API Extensions

### Additional Admin Endpoints Needed
```typescript
// Add to src/modules/admin/controller.js

// GET /admin/wallets - Paginated wallet list with filters
export const getWallets = async (req, res) => { ... };

// GET /admin/wallets/:walletId - Single wallet with details
export const getWallet = async (req, res) => { ... };

// GET /admin/wallets/:walletId/transactions - Wallet transactions
export const getWalletTransactions = async (req, res) => { ... };

// PUT /admin/wallets/:walletId/status - Update wallet status
export const updateWalletStatus = async (req, res) => { ... };

// GET /admin/users - Paginated user list
export const getUsers = async (req, res) => { ... };

// PUT /admin/users/:userId/role - Update user role
export const updateUserRole = async (req, res) => { ... };

// PUT /admin/users/:userId/whatsapp-optin - Toggle WhatsApp
export const toggleWhatsAppOptIn = async (req, res) => { ... };

// GET /admin/transactions - Advanced filtered transactions
export const getTransactions = async (req, res) => { ... };

// POST /admin/reconcile/bulk - Bulk reconcile all wallets
export const bulkReconcile = async (req, res) => { ... };

// GET /admin/analytics/overview - Dashboard metrics
export const getAnalyticsOverview = async (req, res) => { ... };

// GET /admin/analytics/volume - Transaction volume data
export const getTransactionVolume = async (req, res) => { ... };

// GET /admin/analytics/top-users - Top users by volume
export const getTopUsers = async (req, res) => { ... };

// GET /admin/webhooks - Webhook events with filters
export const getWebhookEvents = async (req, res) => { ... };

// POST /admin/webhooks/:eventId/retry - Retry failed webhook
export const retryWebhook = async (req, res) => { ... };

// GET /admin/health - System health check
export const getSystemHealth = async (req, res) => { ... };

// GET /admin/config - System configuration
export const getSystemConfig = async (req, res) => { ... };

// GET /admin/reports/:type - Generate CSV reports
export const generateReport = async (req, res) => { ... };
```

---

## Security Considerations

1. **Admin Routes Protection**
   - All admin endpoints require `ADMIN` role
   - Implement rate limiting on admin endpoints
   - Log all admin actions for audit trail

2. **Data Access**
   - Admins can view all wallets/transactions
   - Mask sensitive data (PII) in logs
   - Implement field-level permissions if needed

3. **Actions**
   - Freeze/Unfreeze wallet - reversible
   - Close wallet - irreversible (confirm dialog)
   - Reconcile - read-only operation
   - Bulk operations - require confirmation

4. **Audit Logging**
   ```javascript
   // Add to admin controller
   await AuditLog.create({
     adminId: req.user.id,
     action: 'FREEZE_WALLET',
     targetType: 'WALLET',
     targetId: walletId,
     details: { previousStatus: wallet.status, newStatus: 'FROZEN' },
     ip: req.ip,
   });
   ```

---

## Deployment Checklist

- [ ] Admin panel on separate subdomain (admin.salonmaster.com)
- [ ] WAF rules for admin panel
- [ ] IP allowlist for admin access
- [ ] 2FA for admin accounts
- [ ] Session timeout (15 min inactivity)
- [ ] Audit log retention (1 year)
- [ ] Monitoring alerts for admin actions
- [ ] Regular penetration testing
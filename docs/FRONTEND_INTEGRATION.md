# Frontend Integration Guide

Complete React/TypeScript integration for the Salon Master Wallet API.

## Table of Contents
1. [Setup & Configuration](#setup--configuration)
2. [API Client](#api-client)
3. [Authentication](#authentication)
4. [Wallet Operations](#wallet-operations)
5. [Payment Flow (Razorpay)](#payment-flow-razorpay)
6. [Transaction History](#transaction-history)
7. [Error Handling](#error-handling)
8. [Idempotency Best Practices](#idempotency-best-practices)
9. [Complete Example](#complete-example)

---

## Setup & Configuration

### Install Dependencies
```bash
npm install axios uuid react-query  # or @tanstack/react-query v5
```

### Environment Variables
```env
# .env.local
VITE_API_BASE_URL=http://localhost:3000/api/v1
VITE_RAZORPAY_KEY_ID=rzp_test_xxx
```

---

## API Client

### `src/lib/api/client.ts`
```typescript
import axios, { AxiosError, AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import { v4 as uuidv4 } from 'uuid';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000/api/v1';

class ApiClient {
  private client: AxiosInstance;
  private token: string | null = null;

  constructor() {
    this.client = axios.create({
      baseURL: API_BASE_URL,
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });

    // Request interceptor - add auth token
    this.client.interceptors.request.use(
      (config: InternalAxiosRequestConfig) => {
        if (this.token) {
          config.headers.Authorization = `Bearer ${this.token}`;
        }
        // Add request ID for tracing
        config.headers['X-Request-ID'] = uuidv4();
        return config;
      },
      (error) => Promise.reject(error)
    );

    // Response interceptor - handle errors
    this.client.interceptors.response.use(
      (response) => response,
      (error: AxiosError) => {
        if (error.response?.status === 401) {
          this.clearToken();
          window.location.href = '/login';
        }
        return Promise.reject(this.normalizeError(error));
      }
    );
  }

  setToken(token: string | null) {
    this.token = token;
    if (token) {
      localStorage.setItem('auth_token', token);
    } else {
      localStorage.removeItem('auth_token');
    }
  }

  getToken(): string | null {
    if (!this.token) {
      this.token = localStorage.getItem('auth_token');
    }
    return this.token;
  }

  clearToken() {
    this.token = null;
    localStorage.removeItem('auth_token');
  }

  private normalizeError(error: AxiosError): ApiError {
    if (error.response?.data) {
      const data = error.response.data as any;
      return {
        code: data.error?.code || error.response.status,
        message: data.error?.message || error.message,
        details: data.error?.details,
      };
    }
    return {
      code: error.response?.status || 500,
      message: error.message || 'Network error',
    };
  }

  // HTTP methods
  get<T>(url: string, params?: any) {
    return this.client.get<ApiResponse<T>>(url, { params });
  }

  post<T>(url: string, data?: any) {
    return this.client.post<ApiResponse<T>>(url, data);
  }

  patch<T>(url: string, data?: any) {
    return this.client.patch<ApiResponse<T>>(url, data);
  }

  delete<T>(url: string) {
    return this.client.delete<ApiResponse<T>>(url);
  }
}

export const api = new ApiClient();

// Types
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: {
    code: number;
    message: string;
    details?: any;
  };
  hasMore?: boolean;
  nextCursor?: string;
}

export interface ApiError {
  code: number;
  message: string;
  details?: any;
}
```

---

## Authentication

### `src/features/auth/authApi.ts`
```typescript
import { api, ApiResponse } from '@/lib/api/client';

export interface User {
  _id: string;
  name: string;
  email: string;
  phone: string;
  role: 'USER' | 'ADMIN';
  whatsappOptIn: boolean;
}

export interface LoginResponse {
  user: User;
  token: string;
}

export const authApi = {
  async login(email: string, password: string): Promise<LoginResponse> {
    const response = await api.post<LoginResponse>('/auth/login', { email, password });
    if (response.data.success && response.data.data) {
      api.setToken(response.data.data.token);
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Login failed');
  },

  async register(data: { name: string; email: string; phone: string; password: string }): Promise<LoginResponse> {
    const response = await api.post<LoginResponse>('/auth/register', data);
    if (response.data.success && response.data.data) {
      api.setToken(response.data.data.token);
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Registration failed');
  },

  logout() {
    api.clearToken();
  },

  getCurrentUser(): User | null {
    const token = api.getToken();
    if (!token) return null;
    try {
      const payload = JSON.parse(atob(token.split('.')[1]));
      return {
        _id: payload.id,
        name: '',
        email: '',
        phone: '',
        role: payload.role,
        whatsappOptIn: false,
      };
    } catch {
      return null;
    }
  },

  isAuthenticated(): boolean {
    return !!api.getToken();
  },

  isAdmin(): boolean {
    const token = api.getToken();
    if (!token) return false;
    try {
      const payload = JSON.parse(atob(token.split('.')[1]));
      return payload.role === 'ADMIN';
    } catch {
      return false;
    }
  },
};
```

### `src/hooks/useAuth.ts`
```typescript
import { useState, useEffect, createContext, useContext, ReactNode } from 'react';
import { authApi, User, LoginResponse } from '@/features/auth/authApi';

interface AuthContextType {
  user: User | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (data: any) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const initAuth = async () => {
      if (authApi.isAuthenticated()) {
        const currentUser = authApi.getCurrentUser();
        setUser(currentUser);
      }
      setLoading(false);
    };
    initAuth();
  }, []);

  const login = async (email: string, password: string) => {
    const { user: loggedInUser } = await authApi.login(email, password);
    setUser(loggedInUser);
  };

  const register = async (data: any) => {
    const { user: registeredUser } = await authApi.register(data);
    setUser(registeredUser);
  };

  const logout = () => {
    authApi.logout();
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, register, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
}
```

---

## Wallet Operations

### Types
```typescript
// src/features/wallet/types.ts

export interface Wallet {
  _id: string;
  userId: string;
  balance: number;      // paise
  heldBalance: number;  // paise
  currency: 'INR';
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
  limits: {
    dailyMax: number;
    perTxnMax: number;
    maxBalance: number;
  };
}

export interface Transaction {
  _id: string;
  txnId: string;
  walletId: string;
  type: 'TOPUP' | 'DEBIT' | 'CREDIT' | 'TRANSFER' | 'REFUND' | 'REVERSAL' | 'HOLD' | 'RELEASE' | 'CAPTURE';
  amount: number;
  status: 'INITIATED' | 'PENDING' | 'SUCCESS' | 'FAILED' | 'REVERSED' | 'PARTIALLY_REFUNDED' | 'REFUNDED';
  referenceType: 'PAYMENT_ORDER' | 'TRANSFER' | 'REFUND' | 'HOLD' | 'MANUAL';
  referenceId: string;
  reversalOf?: string;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface WalletOperationResult {
  wallet: Wallet;
  txn: Transaction;
  ledgerEntry?: any;
}

export interface TransferResult {
  fromWallet: Wallet;
  toWallet: Wallet;
  debitTxn: Transaction;
  creditTxn: Transaction;
}

export interface HoldReleaseCaptureRequest {
  amount: number;
  idempotencyKey: string;
}

export interface TransferRequest {
  amount: number;
  toWalletId: string;
  idempotencyKey: string;
}
```

### Wallet API
```typescript
// src/features/wallet/walletApi.ts
import { api, ApiResponse } from '@/lib/api/client';
import { Wallet, Transaction, WalletOperationResult, TransferResult, PaginatedResponse } from './types';
import { v4 as uuidv4 } from 'uuid';

function generateIdempotencyKey(prefix: string = 'wallet'): string {
  return `${prefix}_${uuidv4()}`;
}

export const walletApi = {
  // Get wallet balance
  async getWallet(): Promise<Wallet> {
    const response = await api.get<ApiResponse<Wallet>>('/wallet');
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Failed to fetch wallet');
  },

  // Debit wallet
  async debit(amount: number, idempotencyKey?: string): Promise<WalletOperationResult> {
    const response = await api.post<ApiResponse<WalletOperationResult>>('/wallet/debit', {
      amount,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('debit'),
    });
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Debit failed');
  },

  // Credit wallet
  async credit(amount: number, idempotencyKey?: string): Promise<WalletOperationResult> {
    const response = await api.post<ApiResponse<WalletOperationResult>>('/wallet/credit', {
      amount,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('credit'),
    });
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Credit failed');
  },

  // Transfer between wallets
  async transfer(toWalletId: string, amount: number, idempotencyKey?: string): Promise<TransferResult> {
    const response = await api.post<ApiResponse<TransferResult>>('/wallet/transfer', {
      amount,
      toWalletId,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('transfer'),
    });
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Transfer failed');
  },

  // Hold amount
  async hold(amount: number, idempotencyKey?: string): Promise<WalletOperationResult> {
    const response = await api.post<ApiResponse<WalletOperationResult>>('/wallet/hold', {
      amount,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('hold'),
    });
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Hold failed');
  },

  // Release hold
  async releaseHold(holdTxnId: string, amount: number, idempotencyKey?: string): Promise<WalletOperationResult> {
    const response = await api.post<ApiResponse<WalletOperationResult>>(`/wallet/hold/${holdTxnId}/release`, {
      amount,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('release'),
    });
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Release hold failed');
  },

  // Capture hold
  async captureHold(holdTxnId: string, amount: number, idempotencyKey?: string): Promise<WalletOperationResult> {
    const response = await api.post<ApiResponse<WalletOperationResult>>(`/wallet/hold/${holdTxnId}/capture`, {
      amount,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('capture'),
    });
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Capture hold failed');
  },

  // Get transaction history
  async getTransactions(cursor?: string, limit: number = 20): Promise<PaginatedResponse<Transaction>> {
    const response = await api.get<ApiResponse<PaginatedResponse<Transaction>>>('/wallet/transactions', {
      cursor,
      limit,
    });
    if (response.data.success && response.data.data) {
      return response.data.data as any;
    }
    throw new Error(response.data.error?.message || 'Failed to fetch transactions');
  },

  // Get single transaction
  async getTransaction(id: string): Promise<Transaction> {
    const response = await api.get<ApiResponse<Transaction>>(`/wallet/transactions/${id}`);
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Transaction not found');
  },
};
```

### React Query Hooks
```typescript
// src/features/wallet/hooks.ts
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { walletApi, Wallet, Transaction, PaginatedResponse } from './walletApi';

export const walletKeys = {
  all: ['wallet'] as const,
  balance: () => [...walletKeys.all, 'balance'] as const,
  transactions: (cursor?: string) => [...walletKeys.all, 'transactions', cursor] as const,
  transaction: (id: string) => [...walletKeys.all, 'transaction', id] as const,
};

export function useWallet() {
  return useQuery({
    queryKey: walletKeys.balance(),
    queryFn: walletApi.getWallet,
    staleTime: 30000, // 30 seconds
    refetchOnWindowFocus: false,
  });
}

export function useTransactions(cursor?: string, limit: number = 20) {
  return useQuery({
    queryKey: walletKeys.transactions(cursor),
    queryFn: () => walletApi.getTransactions(cursor, limit),
    staleTime: 60000,
    placeholderData: (previousData) => previousData,
  });
}

export function useTransaction(id: string) {
  return useQuery({
    queryKey: walletKeys.transaction(id),
    queryFn: () => walletApi.getTransaction(id),
    enabled: !!id,
  });
}

export function useDebit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ amount, idempotencyKey }: { amount: number; idempotencyKey?: string }) =>
      walletApi.debit(amount, idempotencyKey),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: walletKeys.balance() });
      queryClient.invalidateQueries({ queryKey: walletKeys.all });
    },
  });
}

export function useCredit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ amount, idempotencyKey }: { amount: number; idempotencyKey?: string }) =>
      walletApi.credit(amount, idempotencyKey),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: walletKeys.balance() });
      queryClient.invalidateQueries({ queryKey: walletKeys.all });
    },
  });
}

export function useTransfer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ toWalletId, amount, idempotencyKey }: { toWalletId: string; amount: number; idempotencyKey?: string }) =>
      walletApi.transfer(toWalletId, amount, idempotencyKey),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: walletKeys.balance() });
      queryClient.invalidateQueries({ queryKey: walletKeys.all });
    },
  });
}

export function useHold() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ amount, idempotencyKey }: { amount: number; idempotencyKey?: string }) =>
      walletApi.hold(amount, idempotencyKey),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: walletKeys.balance() });
      queryClient.invalidateQueries({ queryKey: walletKeys.all });
    },
  });
}

export function useReleaseHold() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ holdTxnId, amount, idempotencyKey }: { holdTxnId: string; amount: number; idempotencyKey?: string }) =>
      walletApi.releaseHold(holdTxnId, amount, idempotencyKey),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: walletKeys.balance() });
      queryClient.invalidateQueries({ queryKey: walletKeys.all });
    },
  });
}

export function useCaptureHold() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ holdTxnId, amount, idempotencyKey }: { holdTxnId: string; amount: number; idempotencyKey?: string }) =>
      walletApi.captureHold(holdTxnId, amount, idempotencyKey),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: walletKeys.balance() });
      queryClient.invalidateQueries({ queryKey: walletKeys.all });
    },
  });
}
```

---

## Payment Flow (Razorpay)

### Types
```typescript
// src/features/payment/types.ts

export interface PaymentOrder {
  _id: string;
  userId: string;
  walletId: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  amount: number;
  status: 'CREATED' | 'PAID' | 'FAILED' | 'EXPIRED';
  referenceType: 'PAYMENT_ORDER' | 'TRANSFER';
  referenceId: string;
  refunds: Refund[];
  createdAt: string;
  updatedAt: string;
}

export interface Refund {
  refundId: string;
  amount: number;
  status: 'PENDING' | 'PROCESSING' | 'SUCCESS' | 'FAILED';
  razorpayRefundId?: string;
}

export interface CreateOrderRequest {
  amount: number;
  referenceType: 'PAYMENT_ORDER' | 'TRANSFER';
  referenceId: string;
}

export interface CreateOrderResponse {
  order: {
    id: string;
    amount: number;
    currency: 'INR';
    receipt: string;
  };
  txn: Transaction;
}

export interface VerifyPaymentRequest {
  order_id: string;
  payment_id: string;
  signature: string;
}

export interface RefundRequest {
  paymentOrderId: string;
  amount: number;
  reason?: string;
}
```

### Payment API
```typescript
// src/features/payment/paymentApi.ts
import { api, ApiResponse } from '@/lib/api/client';
import { CreateOrderRequest, CreateOrderResponse, VerifyPaymentRequest, RefundRequest, PaymentOrder } from './types';

export const paymentApi = {
  // Create payment order
  async createOrder(data: CreateOrderRequest): Promise<CreateOrderResponse> {
    const response = await api.post<ApiResponse<CreateOrderResponse>>('/payment/orders', data);
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Failed to create payment order');
  },

  // Verify payment signature
  async verifyPayment(data: VerifyPaymentRequest): Promise<any> {
    const response = await api.post<ApiResponse<any>>('/payment/verify', data);
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Payment verification failed');
  },

  // Initiate refund
  async initiateRefund(data: RefundRequest): Promise<{ refundId: string; razorpayRefundId: string; status: string }> {
    const response = await api.post<ApiResponse<any>>('/payment/refund', data);
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Refund initiation failed');
  },

  // Get payment order
  async getPaymentOrder(id: string): Promise<PaymentOrder> {
    const response = await api.get<ApiResponse<PaymentOrder>>(`/payment/orders/${id}`);
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Payment order not found');
  },
};
```

### Razorpay Checkout Component
```typescript
// src/features/payment/RazorpayCheckout.tsx
import { useState } from 'react';
import { useWallet } from '../wallet/hooks';
import { paymentApi } from './paymentApi';

interface RazorpayCheckoutProps {
  amount: number; // in paise
  referenceId: string;
  onSuccess?: (data: any) => void;
  onError?: (error: Error) => void;
  onClose?: () => void;
}

declare global {
  interface Window {
    Razorpay: any;
  }
}

export function RazorpayCheckout({ amount, referenceId, onSuccess, onError, onClose }: RazorpayCheckoutProps) {
  const [loading, setLoading] = useState(false);
  const { refetch: refetchWallet } = useWallet();

  const loadRazorpayScript = (): Promise<boolean> => {
    return new Promise((resolve) => {
      if (window.Razorpay) {
        resolve(true);
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.body.appendChild(script);
    });
  };

  const handlePayment = async () => {
    setLoading(true);
    try {
      // 1. Create order on backend
      const orderResponse = await paymentApi.createOrder({
        amount,
        referenceType: 'PAYMENT_ORDER',
        referenceId,
      });

      // 2. Load Razorpay script
      const loaded = await loadRazorpayScript();
      if (!loaded) {
        throw new Error('Failed to load Razorpay SDK');
      }

      // 3. Open Razorpay checkout
      const options = {
        key: import.meta.env.VITE_RAZORPAY_KEY_ID,
        amount: orderResponse.order.amount,
        currency: orderResponse.order.currency,
        name: 'Salon Master',
        description: 'Wallet Top-up',
        order_id: orderResponse.order.id,
        handler: async (response: any) => {
          // 4. Verify payment on backend
          try {
            const verifyResponse = await paymentApi.verifyPayment({
              order_id: response.razorpay_order_id,
              payment_id: response.razorpay_payment_id,
              signature: response.razorpay_signature,
            });
            
            // 5. Refresh wallet balance
            await refetchWallet();
            onSuccess?.(verifyResponse);
          } catch (error) {
            onError?.(error as Error);
          }
        },
        prefill: {
          // Prefill user details if available
        },
        theme: {
          color: '#6366f1',
        },
        modal: {
          ondismiss: () => {
            onClose?.();
          },
        },
      };

      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', (response: any) => {
        onError?.(new Error(response.error.description));
      });
      rzp.open();
    } catch (error) {
      onError?.(error as Error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <button
      onClick={handlePayment}
      disabled={loading}
      className="px-6 py-3 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 transition-colors"
    >
      {loading ? 'Processing...' : `Add ₹${(amount / 100).toFixed(2)} to Wallet`}
    </button>
  );
}
```

---

## Transaction History

### Transaction List Component
```typescript
// src/features/wallet/TransactionList.tsx
import { useState, useCallback } from 'react';
import { useTransactions } from './hooks';
import { Transaction } from './types';
import { formatCurrency, formatDate, getTransactionTypeLabel, getTransactionStatusColor } from '@/lib/utils';

export function TransactionList() {
  const [cursor, setCursor] = useState<string | undefined>();
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  const { data, isLoading, isError, error, refetch } = useTransactions(cursor);

  // Merge paginated data
  if (data) {
    setTransactions(prev => cursor ? [...prev, ...data.data] : data.data);
    setHasMore(data.hasMore);
  }

  const loadMore = useCallback(async () => {
    if (!hasMore || loadingMore || !cursor) return;
    setLoadingMore(true);
    // The query will automatically fetch with the new cursor
    setTimeout(() => setLoadingMore(false), 1000);
  }, [cursor, hasMore, loadingMore]);

  if (isLoading && transactions.length === 0) {
    return <div className="flex items-center justify-center p-8">Loading transactions...</div>;
  }

  if (isError) {
    return <div className="text-red-500 p-4">Error: {(error as Error).message}</div>;
  }

  return (
    <div className="space-y-4">
      {transactions.length === 0 ? (
        <div className="text-center text-gray-500 py-8">No transactions yet</div>
      ) : (
        <div className="divide-y divide-gray-200">
          {transactions.map((txn) => (
            <TransactionItem key={txn._id} transaction={txn} />
          ))}
        </div>
      )}

      {hasMore && (
        <button
          onClick={loadMore}
          disabled={loadingMore}
          className="w-full px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50"
        >
          {loadingMore ? 'Loading...' : 'Load More'}
        </button>
      )}
    </div>
  );
}

function TransactionItem({ transaction }: { transaction: Transaction }) {
  const isCredit = ['CREDIT', 'TOPUP', 'REFUND', 'RELEASE'].includes(transaction.type);
  const isDebit = ['DEBIT', 'HOLD', 'CAPTURE'].includes(transaction.type);
  const isTransfer = transaction.type === 'TRANSFER';

  return (
    <div className="flex items-center justify-between p-4 bg-white rounded-lg shadow-sm">
      <div className="flex items-center space-x-4">
        <div
          className={`w-10 h-10 rounded-full flex items-center justify-center ${
            isCredit ? 'bg-green-100 text-green-600' :
            isDebit ? 'bg-red-100 text-red-600' :
            'bg-blue-100 text-blue-600'
          }`}
        >
          {isCredit ? '↓' : isDebit ? '↑' : '↔'}
        </div>
        <div>
          <p className="font-medium text-gray-900">{getTransactionTypeLabel(transaction.type)}</p>
          <p className="text-sm text-gray-500">
            {transaction.referenceType} • {formatDate(transaction.createdAt)}
          </p>
        </div>
      </div>
      <div className="text-right">
        <p className={`font-semibold ${isCredit ? 'text-green-600' : isDebit ? 'text-red-600' : 'text-blue-600'}`}>
          {isCredit ? '+' : isDebit ? '-' : ''}{formatCurrency(transaction.amount)}
        </p>
        <span className={`inline-flex px-2 py-1 text-xs rounded-full ${getTransactionStatusColor(transaction.status)}`}>
          {transaction.status}
        </span>
      </div>
    </div>
  );
}
```

### Utility Functions
```typescript
// src/lib/utils.ts

export function formatCurrency(paise: number): string {
  return `₹${(paise / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

export function formatDate(dateString: string): string {
  return new Date(dateString).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getTransactionTypeLabel(type: string): string {
  const labels: Record<string, string> = {
    TOPUP: 'Wallet Top-up',
    DEBIT: 'Debit',
    CREDIT: 'Credit',
    TRANSFER: 'Transfer',
    REFUND: 'Refund',
    REVERSAL: 'Reversal',
    HOLD: 'Amount Held',
    RELEASE: 'Hold Released',
    CAPTURE: 'Hold Captured',
  };
  return labels[type] || type;
}

export function getTransactionStatusColor(status: string): string {
  const colors: Record<string, string> = {
    SUCCESS: 'bg-green-100 text-green-800',
    FAILED: 'bg-red-100 text-red-800',
    PENDING: 'bg-yellow-100 text-yellow-800',
    INITIATED: 'bg-blue-100 text-blue-800',
    REVERSED: 'bg-purple-100 text-purple-800',
    PARTIALLY_REFUNDED: 'bg-orange-100 text-orange-800',
    REFUNDED: 'bg-green-100 text-green-800',
  };
  return colors[status] || 'bg-gray-100 text-gray-800';
}

export function paiseToRupees(paise: number): number {
  return paise / 100;
}

export function rupeesToPaise(rupees: number): number {
  return Math.round(rupees * 100);
}
```

---

## Error Handling

### Global Error Boundary
```typescript
// src/components/ErrorBoundary.tsx
import { Component, ErrorInfo, ReactNode } from 'react';

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
  error?: Error;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Error caught by boundary:', error, errorInfo);
    // Send to error tracking service (Sentry, etc.)
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }
      return (
        <div className="min-h-screen flex items-center justify-center p-4">
          <div className="text-center">
            <h1 className="text-2xl font-bold text-gray-900 mb-2">Something went wrong</h1>
            <p className="text-gray-500 mb-4">{this.state.error?.message}</p>
            <button
              onClick={() => this.setState({ hasError: false, error: undefined })}
              className="px-4 py-2 bg-indigo-600 text-white rounded-lg"
            >
              Try Again
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
```

### API Error Hook
```typescript
// src/hooks/useApiError.ts
import { useCallback } from 'react';
import { useToast } from '@/components/Toast';
import { ApiError } from '@/lib/api/client';

export function useApiError() {
  const { showToast } = useToast();

  const handleError = useCallback((error: ApiError | Error, customMessage?: string) => {
    const message = customMessage || error.message || 'An unexpected error occurred';
    
    showToast({
      type: 'error',
      title: 'Error',
      message,
      duration: 5000,
    });

    // Log for debugging
    console.error('API Error:', error);
  }, [showToast]);

  return { handleError };
}
```

---

## Idempotency Best Practices

### Client-Side Idempotency Key Generation
```typescript
// src/lib/idempotency.ts

const STORAGE_KEY = 'idempotency_keys';

interface StoredKey {
  key: string;
  operation: string;
  timestamp: number;
  response?: any;
}

export function generateIdempotencyKey(operation: string): string {
  return `${operation}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

export function storeIdempotencyKey(key: string, operation: string, response?: any): void {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]') as StoredKey[];
    stored.push({ key, operation, timestamp: Date.now(), response });
    // Keep last 100 keys
    if (stored.length > 100) stored.shift();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Ignore storage errors
  }
}

export function getStoredResponse(key: string): any | null {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]') as StoredKey[];
    const found = stored.find(k => k.key === key);
    return found?.response || null;
  } catch {
    return null;
  }
}

export function clearOldIdempotencyKeys(maxAgeMs: number = 24 * 60 * 60 * 1000): void {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]') as StoredKey[];
    const now = Date.now();
    const filtered = stored.filter(k => now - k.timestamp < maxAgeMs);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(filtered));
  } catch {
    // Ignore
  }
}
```

### Idempotent Mutation Hook
```typescript
// src/hooks/useIdempotentMutation.ts
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { generateIdempotencyKey, storeIdempotencyKey, getStoredResponse } from '@/lib/idempotency';
import { useApiError } from './useApiError';

interface IdempotentMutationOptions<TData, TVariables> {
  mutationFn: (variables: TVariables & { idempotencyKey: string }) => Promise<TData>;
  operationName: string;
  onSuccess?: (data: TData, variables: TVariables) => void;
  invalidateKeys?: string[][];
}

export function useIdempotentMutation<TData, TVariables>({
  mutationFn,
  operationName,
  onSuccess,
  invalidateKeys = [],
}: IdempotentMutationOptions<TData, TVariables>) {
  const queryClient = useQueryClient();
  const { handleError } = useApiError();

  return useMutation({
    mutationFn: async (variables: TVariables) => {
      const idempotencyKey = generateIdempotencyKey(operationName);
      
      // Check if we have a stored response (for retries)
      const storedResponse = getStoredResponse(idempotencyKey);
      if (storedResponse) {
        return storedResponse;
      }

      try {
        const result = await mutationFn({ ...variables, idempotencyKey } as any);
        storeIdempotencyKey(idempotencyKey, operationName, result);
        return result;
      } catch (error) {
        handleError(error as any, `${operationName} failed`);
        throw error;
      }
    },
    onSuccess: (data, variables) => {
      // Invalidate related queries
      invalidateKeys.forEach(key => queryClient.invalidateQueries({ queryKey: key }));
      onSuccess?.(data, variables);
    },
  });
}
```

---

## Complete Example: Wallet Dashboard

```tsx
// src/pages/WalletDashboard.tsx
import { useState } from 'react';
import { useWallet, useDebit, useCredit, useTransfer, useHold, useReleaseHold, useCaptureHold } from '@/features/wallet/hooks';
import { RazorpayCheckout } from '@/features/payment/RazorpayCheckout';
import { TransactionList } from '@/features/wallet/TransactionList';
import { formatCurrency, paiseToRupees } from '@/lib/utils';

export function WalletDashboard() {
  const { data: wallet, isLoading, error, refetch } = useWallet();
  const debit = useDebit();
  const credit = useCredit();
  const transfer = useTransfer();
  const hold = useHold();
  const releaseHold = useReleaseHold();
  const captureHold = useCaptureHold();

  const [showTopUp, setShowTopUp] = useState(false);
  const [topUpAmount, setTopUpAmount] = useState('');

  if (isLoading) return <div className="p-8 text-center">Loading wallet...</div>;
  if (error) return <div className="p-8 text-center text-red-500">Failed to load wallet</div>;

  const availableBalance = wallet ? paiseToRupees(wallet.balance - wallet.heldBalance) : 0;
  const heldBalance = wallet ? paiseToRupees(wallet.heldBalance) : 0;

  const handleTopUp = () => {
    const amount = parseFloat(topUpAmount);
    if (amount > 0) {
      setShowTopUp(true);
    }
  };

  const handleDebit = async () => {
    const amount = parseFloat(prompt('Enter amount to debit (₹):') || '0');
    if (amount > 0) {
      try {
        await debit.mutateAsync({ amount: amount * 100 });
        alert('Debit successful!');
      } catch (e) {
        alert('Debit failed');
      }
    }
  };

  const handleHold = async () => {
    const amount = parseFloat(prompt('Enter amount to hold (₹):') || '0');
    if (amount > 0) {
      try {
        const result = await hold.mutateAsync({ amount: amount * 100 });
        alert(`Hold created! Transaction ID: ${result.txn.txnId}`);
      } catch (e) {
        alert('Hold failed');
      }
    }
  };

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-6">
      {/* Wallet Balance Card */}
      <div className="bg-gradient-to-r from-indigo-600 to-purple-600 rounded-2xl p-8 text-white">
        <h2 className="text-sm font-medium opacity-80 mb-2">Available Balance</h2>
        <p className="text-4xl font-bold">{formatCurrency(wallet?.balance || 0)}</p>
        
        <div className="mt-6 grid grid-cols-2 gap-4">
          <div className="bg-white/10 rounded-xl p-4">
            <p className="text-sm opacity-80">Available</p>
            <p className="text-xl font-semibold">₹{availableBalance.toFixed(2)}</p>
          </div>
          {heldBalance > 0 && (
            <div className="bg-white/10 rounded-xl p-4">
              <p className="text-sm opacity-80">On Hold</p>
              <p className="text-xl font-semibold">₹{heldBalance.toFixed(2)}</p>
            </div>
          )}
        </div>

        <div className="mt-6 flex flex-wrap gap-3">
          <RazorpayCheckout
            amount={50000}
            referenceId={`topup_${Date.now()}`}
            onSuccess={() => { refetch(); setShowTopUp(false); }}
            onError={(e) => alert(e.message)}
          />
          <button
            onClick={handleDebit}
            disabled={debit.isPending}
            className="px-4 py-2 bg-white/20 text-white rounded-lg hover:bg-white/30 disabled:opacity-50"
          >
            Debit
          </button>
          <button
            onClick={handleHold}
            disabled={hold.isPending}
            className="px-4 py-2 bg-white/20 text-white rounded-lg hover:bg-white/30 disabled:opacity-50"
          >
            Hold
          </button>
        </div>
      </div>

      {/* Quick Actions */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <QuickActionCard
          title="Add Money"
          icon="💳"
          onClick={() => setShowTopUp(true)}
        />
        <QuickActionCard
          title="Send Money"
          icon="📤"
          onClick={() => alert('Transfer UI')}
        />
        <QuickActionCard
          title="Request Money"
          icon="📥"
          onClick={() => alert('Request UI')}
        />
        <QuickActionCard
          title="History"
          icon="📜"
          onClick={() => document.getElementById('history')?.scrollIntoView()}
        />
      </div>

      {/* Transaction History */}
      <section id="history" className="bg-white rounded-2xl shadow-sm p-6">
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-xl font-semibold text-gray-900">Transaction History</h2>
        </div>
        <TransactionList />
      </section>

      {/* Top-up Modal */}
      {showTopUp && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl p-6 w-full max-w-md">
            <h3 className="text-lg font-semibold mb-4">Add Money to Wallet</h3>
            <input
              type="number"
              value={topUpAmount}
              onChange={(e) => setTopUpAmount(e.target.value)}
              placeholder="Enter amount (₹)"
              className="w-full px-4 py-3 border border-gray-300 rounded-lg mb-4 text-lg"
              min="1"
              max="100000"
            />
            <RazorpayCheckout
              amount={parseFloat(topUpAmount) * 100 || 10000}
              referenceId={`topup_${Date.now()}`}
              onSuccess={() => { refetch(); setShowTopUp(false); setTopUpAmount(''); }}
              onError={(e) => alert(e.message)}
              onClose={() => setShowTopUp(false)}
            />
            <button
              onClick={() => setShowTopUp(false)}
              className="w-full mt-4 px-4 py-2 text-gray-600 hover:text-gray-900"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function QuickActionCard({ title, icon, onClick }: { title: string; icon: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="bg-white rounded-xl p-6 shadow-sm hover:shadow-md transition-shadow text-left"
    >
      <div className="text-3xl mb-2">{icon}</div>
      <p className="font-medium text-gray-900">{title}</p>
    </button>
  );
}
```

---

## Admin Panel Integration

### Admin API
```typescript
// src/features/admin/adminApi.ts
import { api, ApiResponse } from '@/lib/api/client';
import { Transaction, Wallet } from '@/features/wallet/types';

export interface ReconcileResult {
  calculatedBalance: number;
  walletBalance: number;
  difference: number;
  totalDebits: number;
  totalCredits: number;
  entryCount: number;
}

export const adminApi = {
  // Get all transactions (paginated)
  async getAllTransactions(cursor?: string, limit: number = 50) {
    const response = await api.get<ApiResponse<any>>('/admin/transactions', { cursor, limit });
    if (response.data.success) {
      return response.data.data as { data: Transaction[]; hasMore: boolean; nextCursor?: string };
    }
    throw new Error(response.data.error?.message || 'Failed to fetch transactions');
  },

  // Freeze/unfreeze/close wallet
  async freezeUnfreezeWallet(walletId: string, status: 'ACTIVE' | 'FROZEN' | 'CLOSED'): Promise<Wallet> {
    const response = await api.post<ApiResponse<Wallet>>(`/admin/wallets/${walletId}/freeze-unfreeze`, { status });
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Failed to update wallet status');
  },

  // Reconcile wallet
  async reconcileWallet(walletId: string): Promise<ReconcileResult> {
    const response = await api.post<ApiResponse<ReconcileResult>>(`/admin/wallets/${walletId}/reconcile`);
    if (response.data.success && response.data.data) {
      return response.data.data;
    }
    throw new Error(response.data.error?.message || 'Reconciliation failed');
  },
};
```

### Admin Dashboard Component
```tsx
// src/pages/AdminDashboard.tsx
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { adminApi, ReconcileResult } from '@/features/admin/adminApi';
import { formatCurrency, formatDate } from '@/lib/utils';
import { useAuth } from '@/hooks/useAuth';

export function AdminDashboard() {
  const { isAdmin } = useAuth();
  const queryClient = useQueryClient();
  const [cursor, setCursor] = useState<string | undefined>();
  const [transactions, setTransactions] = useState<any[]>([]);

  if (!isAdmin) {
    return <div className="p-8 text-center text-red-500">Access denied. Admin only.</div>;
  }

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin', 'transactions', cursor],
    queryFn: () => adminApi.getAllTransactions(cursor),
    staleTime: 30000,
  });

  const freezeWallet = useMutation({
    mutationFn: ({ walletId, status }: { walletId: string; status: 'ACTIVE' | 'FROZEN' | 'CLOSED' }) =>
      adminApi.freezeUnfreezeWallet(walletId, status),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'transactions'] });
    },
  });

  const reconcile = useMutation({
    mutationFn: (walletId: string) => adminApi.reconcileWallet(walletId),
    onSuccess: (result) => {
      alert(`Reconciliation complete. Difference: ${formatCurrency(result.difference)}`);
    },
  });

  if (data) {
    setTransactions(prev => cursor ? [...prev, ...data.data] : data.data);
  }

  return (
    <div className="max-w-6xl mx-auto p-6 space-y-6">
      <h1 className="text-3xl font-bold text-gray-900">Admin Dashboard</h1>

      {/* All Transactions */}
      <section className="bg-white rounded-2xl shadow-sm p-6">
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-xl font-semibold">All Transactions</h2>
          <button
            onClick={() => refetch()}
            disabled={isLoading}
            className="px-4 py-2 bg-indigo-600 text-white rounded-lg disabled:opacity-50"
          >
            Refresh
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="text-left text-sm text-gray-500 border-b">
                <th className="pb-3 px-4">ID</th>
                <th className="pb-3 px-4">User</th>
                <th className="pb-3 px-4">Type</th>
                <th className="pb-3 px-4">Amount</th>
                <th className="pb-3 px-4">Status</th>
                <th className="pb-3 px-4">Reference</th>
                <th className="pb-3 px-4">Date</th>
                <th className="pb-3 px-4">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {transactions.map((txn) => (
                <tr key={txn._id} className="hover:bg-gray-50">
                  <td className="py-3 px-4 text-sm font-mono text-gray-500">{txn._id.slice(-8)}</td>
                  <td className="py-3 px-4 text-sm">{txn.userId?.slice(-8) || 'N/A'}</td>
                  <td className="py-3 px-4 text-sm font-medium">{txn.type}</td>
                  <td className="py-3 px-4 text-sm">{formatCurrency(txn.amount)}</td>
                  <td className="py-3 px-4">
                    <span className={`inline-flex px-2 py-1 text-xs rounded-full ${getStatusColor(txn.status)}`}>
                      {txn.status}
                    </span>
                  </td>
                  <td className="py-3 px-4 text-sm text-gray-500">{txn.referenceType}: {txn.referenceId?.slice(-8)}</td>
                  <td className="py-3 px-4 text-sm text-gray-500">{formatDate(txn.createdAt)}</td>
                  <td className="py-3 px-4">
                    <button
                      onClick={() => reconcile.mutate(txn.walletId)}
                      disabled={reconcile.isPending}
                      className="text-indigo-600 hover:text-indigo-800 text-sm"
                    >
                      Reconcile
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {data?.hasMore && (
          <button
            onClick={() => setCursor(data.nextCursor)}
            disabled={isLoading}
            className="mt-4 w-full px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50"
          >
            Load More
          </button>
        )}
      </section>
    </div>
  );
}

function getStatusColor(status: string): string {
  const colors: Record<string, string> = {
    SUCCESS: 'bg-green-100 text-green-800',
    FAILED: 'bg-red-100 text-red-800',
    PENDING: 'bg-yellow-100 text-yellow-800',
    INITIATED: 'bg-blue-100 text-blue-800',
    REVERSED: 'bg-purple-100 text-purple-800',
  };
  return colors[status] || 'bg-gray-100 text-gray-800';
}
```

---

## Testing Checklist

- [ ] Wallet balance loads correctly
- [ ] Debit/Credit operations work
- [ ] Transfer between wallets works
- [ ] Hold/Release/Capture flow works
- [ ] Payment order creation works
- [ ] Razorpay checkout opens
- [ ] Payment verification settles wallet
- [ ] Transaction history paginates
- [ ] Idempotency prevents duplicate charges
- [ ] Error handling shows user-friendly messages
- [ ] Admin can view all transactions
- [ ] Admin can freeze/unfreeze wallets
- [ ] Admin reconciliation detects mismatches

---

## Production Checklist

- [ ] Set strong JWT_SECRET
- [ ] Configure Razorpay live keys
- [ ] Set up email/WhatsApp providers
- [ ] Configure MongoDB replica set
- [ ] Set up Prometheus/Grafana monitoring
- [ ] Configure rate limiting for production
- [ ] Set up log aggregation (ELK/Datadog)
- [ ] Configure backup strategy for MongoDB
- [ ] Test disaster recovery
- [ ] Load test API endpoints
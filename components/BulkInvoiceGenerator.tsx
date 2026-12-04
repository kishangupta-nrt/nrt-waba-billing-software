'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Papa from 'papaparse';
import JSZip from 'jszip';
import dayjs from 'dayjs';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Collapse,
  ConfigProvider,
  DatePicker,
  Divider,
  Empty,
  Flex,
  Input,
  InputNumber,
  List,
  Modal,
  Row,
  Select,
  Space,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
  Upload,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { Client, CompanySettings, Invoice, BatchClientRow, BatchLineItem } from '@/lib/types';
import { InvoiceTemplate } from './InvoiceTemplate';
import {
  buildBillingPeriodDescription,
  calculateInvoiceTotals,
  currentMonthValue,
  determineTaxMode,
  formatDateForDisplay,
  INDIAN_STATES,
  isValidStateCode,
  monthValueToLabel,
  monthValueToParts,
  todayDateValue,
  validateGstin,
} from '@/lib/taxUtils';
import { numberToIndianWords } from '@/lib/numberToWords';
import { generateBatchUniquePiNumbers } from '@/lib/piNumberUtils';
import { downloadBlob } from '@/lib/csvUtils';
import {
  FileSpreadsheet,
  Download,
  Play,
  CheckCircle2,
  Eye,
  Printer,
  FolderArchive,
  Plus,
  Trash2,
  RefreshCw,
  Upload as UploadIcon,
} from 'lucide-react';

interface BulkInvoiceGeneratorProps {
  clients: Client[];
  companySettings: CompanySettings;
  onSaveInvoicesBatch: (invoices: Invoice[]) => Promise<Invoice[]>;
  existingInvoices?: Invoice[];
}

const MAX_BATCH = 100;

function taxModeFor(stateCode: string, companyStateCode: string) {
  return determineTaxMode(stateCode || '23', companyStateCode || '23');
}

interface ResolvedState {
  stateCode: string;
  stateName: string;
  warning?: string;
}

function normalizeStateCode(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits) return digits.padStart(2, '0').slice(-2);
  return '';
}

function resolveState(
  rawStateName: unknown,
  rawStateCode: unknown,
  gstin: unknown,
  companySettings: CompanySettings
): ResolvedState {
  const companyCode = isValidStateCode(companySettings.state_code || '')
    ? companySettings.state_code
    : '23';
  const companyName =
    INDIAN_STATES.find((s) => s.code === companyCode)?.name ||
    companySettings.state_name ||
    'Madhya Pradesh';
  const fallback: ResolvedState = {
    stateCode: companyCode,
    stateName: companyName,
    warning: `State missing/invalid; defaulted to ${companyName} (${companyCode}).`,
  };

  const name = String(rawStateName ?? '').trim();
  const code = normalizeStateCode(rawStateCode);
  const gstinValue = String(gstin ?? '').trim().toUpperCase();
  const gstinPrefix = /^[0-9]{2}/.test(gstinValue) ? gstinValue.slice(0, 2) : '';

  const byCode = code ? INDIAN_STATES.find((s) => s.code === code) : undefined;
  const byName = name
    ? INDIAN_STATES.find((s) => s.name.toLowerCase() === name.toLowerCase())
    : undefined;
  const byGstin = gstinPrefix ? INDIAN_STATES.find((s) => s.code === gstinPrefix) : undefined;

  const resolved = byCode || byName || byGstin;
  if (resolved) {
    if (byCode && byName && byCode.code !== byName.code) {
      return { stateCode: byCode.code, stateName: byCode.name };
    }
    return { stateCode: resolved.code, stateName: resolved.name };
  }

  if (!name && !code && !gstinPrefix) return fallback;
  if (code === '00' || code === '0') return fallback;
  return fallback;
}

/**
 * Missing or inaccurate buyer details must not block invoice generation.
 * Invalid state codes (for example "00" from an export sheet), missing state
 * names and missing tax modes are resolved from the state name, GSTIN prefix or
 * the company's own state. Any substitution is reported as a warning.
 */
function normalizeRowForGeneration(
  row: BatchClientRow,
  companySettings: CompanySettings
): BatchClientRow {
  let next: BatchClientRow = row;

  if (!isValidStateCode(next.stateCode)) {
    const resolved = resolveState(next.stateName, next.stateCode, next.gstin, companySettings);
    next = {
      ...next,
      stateCode: resolved.stateCode,
      stateName: resolved.stateName,
      warningMsg: resolved.warning,
    };
  } else if (!next.stateName.trim()) {
    next = {
      ...next,
      stateName: INDIAN_STATES.find(s => s.code === next.stateCode)?.name || next.stateName,
    };
  }

  const expectedTaxMode = taxModeFor(next.stateCode, companySettings.state_code);
  if (next.taxMode !== expectedTaxMode) {
    next = { ...next, taxMode: expectedTaxMode };
  }

  return next;
}

function getRowItems(row: BatchClientRow, fallbackDesc: string): BatchLineItem[] {
  if (row.items && row.items.length > 0) return row.items;
  return [
    {
      id: `item_${row.clientId || row.clientName}_0`,
      description: row.messageType || fallbackDesc,
      credits: row.credits,
      rate: row.rate,
    },
  ];
}

function newRowFromClient(
  client: Client,
  companySettings: CompanySettings,
  billingMonth: string,
  formattedDue: string,
  description: string
): BatchClientRow {
  const stateCode = isValidStateCode(client.state_code) ? client.state_code : '23';
  const stateName =
    INDIAN_STATES.find(s => s.code === stateCode)?.name || client.state_name || 'Madhya Pradesh';
  const defaultRate = Number(client.default_rate ?? companySettings.default_rate ?? 0.365);

  return {
    selected: true,
    clientId: client.id,
    clientName: client.name,
    stateName,
    stateCode,
    gstin: client.gstin || '',
    category: client.reference_category || 'General',
    messageType: description,
    credits: 0,
    rate: defaultRate,
    taxMode: taxModeFor(stateCode, companySettings.state_code),
    billingMonth,
    dueOn: formattedDue,
    items: [
      {
        id: `item_${client.id}_${Date.now()}`,
        description,
        credits: 0,
        rate: defaultRate,
      },
    ],
  };
}

export const BulkInvoiceGenerator: React.FC<BulkInvoiceGeneratorProps> = ({
  clients,
  companySettings,
  onSaveInvoicesBatch,
  existingInvoices = [],
}) => {
  const today = todayDateValue();
  const initialMonthValue = currentMonthValue();
  const initialMonthLabel = monthValueToLabel(initialMonthValue);
  const initialDescription = buildBillingPeriodDescription(initialMonthValue);

  const [billingMonth, setBillingMonth] = useState(initialMonthValue);
  const [billingPeriodDesc, setBillingPeriodDesc] = useState(initialDescription);
  const [invoiceDate, setInvoiceDate] = useState(today);
  const [dueDate, setDueDate] = useState(today);

  const [rows, setRows] = useState<BatchClientRow[]>(() =>
    clients.map(client =>
      newRowFromClient(
        client,
        companySettings,
        initialMonthLabel,
        formatDateForDisplay(today),
        initialDescription
      )
    )
  );

  const [globalRate, setGlobalRate] = useState(String(companySettings.default_rate ?? 0.365));
  const [isGenerating, setIsGenerating] = useState(false);
  const [generatedInvoices, setGeneratedInvoices] = useState<Invoice[]>([]);
  const [previewInvoice, setPreviewInvoice] = useState<Invoice | null>(null);
  const [isZipping, setIsZipping] = useState(false);
  const [zipProgress, setZipProgress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [expandedRowKeys, setExpandedRowKeys] = useState<React.Key[]>([]);

  useEffect(() => {
    if (clients.length === 0) return;
    setRows(prev => {
      if (prev.length === 0) {
        return clients.map(client =>
          newRowFromClient(
            client,
            companySettings,
            monthValueToLabel(billingMonth),
            formatDateForDisplay(invoiceDate),
            billingPeriodDesc
          )
        );
      }
      // Append newly added directory clients without overwriting existing edits/CSV rows.
      const existingIds = new Set(prev.map(r => r.clientId).filter(Boolean));
      const existingNames = new Set(prev.map(r => r.clientName.trim().toLowerCase()));
      const additions = clients
        .filter(c => !existingIds.has(c.id) && !existingNames.has(c.name.trim().toLowerCase()))
        .map(c =>
          newRowFromClient(
            c,
            companySettings,
            monthValueToLabel(billingMonth),
            formatDateForDisplay(invoiceDate),
            billingPeriodDesc
          )
        );
      return additions.length > 0 ? [...prev, ...additions] : prev;
    });
  }, [clients, companySettings, billingMonth, invoiceDate, billingPeriodDesc]);

  const handleSyncClientsFromDirectory = () => {
    setError(null);
    setExpandedRowKeys([]);
    setRows(
      clients.map(client =>
        newRowFromClient(
          client,
          companySettings,
          monthValueToLabel(billingMonth),
          formatDateForDisplay(invoiceDate),
          billingPeriodDesc
        )
      )
    );
  };

  const selectedCount = rows.filter(r => r.selected).length;

  const previewPiNumbers = useMemo(() => {
    const numbers = generateBatchUniquePiNumbers(
      existingInvoices,
      Math.max(selectedCount, 1),
      companySettings.voucher_prefix || 'NRT/PI/',
      invoiceDate,
      companySettings.current_voucher_seq || 242
    );
    const map = new Map<number, string>();
    let cursor = 0;
    rows.forEach((row, index) => {
      if (row.selected && cursor < numbers.length) {
        map.set(index, numbers[cursor]);
        cursor += 1;
      }
    });
    return map;
  }, [
    existingInvoices,
    rows,
    selectedCount,
    companySettings.voucher_prefix,
    companySettings.current_voucher_seq,
    invoiceDate,
  ]);
  const isAllSelected = rows.length > 0 && selectedCount === rows.length;
  const formattedInvoiceDate = formatDateForDisplay(invoiceDate);

  const toggleSelectAll = () => {
    const nextVal = !isAllSelected;
    setRows(prev => prev.map(r => ({ ...r, selected: nextVal })));
  };

  const toggleRowSelect = (index: number) => {
    setRows(prev => {
      const copy = [...prev];
      copy[index] = { ...copy[index], selected: !copy[index].selected };
      return copy;
    });
  };

  const handleStateChange = (index: number, stateName: string) => {
    const newState = INDIAN_STATES.find(s => s.name === stateName);
    const code = newState?.code || '23';
    setRows(prev => {
      const copy = [...prev];
      copy[index] = {
        ...copy[index],
        stateName: newState?.name || 'Madhya Pradesh',
        stateCode: code,
        taxMode: taxModeFor(code, companySettings.state_code),
        errorMsg: undefined,
        voucherNo: undefined,
        status: 'pending',
      };
      return copy;
    });
  };

  const updateRow = <K extends keyof BatchClientRow>(
    index: number,
    field: K,
    value: BatchClientRow[K]
  ) => {
    setRows(prev => {
      const copy = [...prev];
      const current = copy[index];
      const next: BatchClientRow = {
        ...current,
        [field]: value,
        errorMsg: undefined,
        voucherNo: undefined,
      };
      // Keep single-item array synchronized when credits/rate are edited directly
      if (field === 'credits' || field === 'rate') {
        const items = [...getRowItems(current, billingPeriodDesc)];
        if (items.length === 1) {
          items[0] = {
            ...items[0],
            [field]: Number(value) || 0,
          };
          next.items = items;
        }
      }
      copy[index] = next;
      return copy;
    });
  };

  const addRowItem = (rowIndex: number) => {
    setRows(prev => {
      const copy = [...prev];
      const row = copy[rowIndex];
      const currentItems = getRowItems(row, billingPeriodDesc);
      const nextItems: BatchLineItem[] = [
        ...currentItems,
        {
          id: `item_${rowIndex}_${Date.now()}_${currentItems.length}`,
          description: buildBillingPeriodDescription(billingMonth, 'Marketing / Service Messages'),
          credits: 0,
          rate: Number(row.rate ?? companySettings.default_rate ?? 0.365),
        },
      ];
      copy[rowIndex] = {
        ...row,
        items: nextItems,
        messageType: `${nextItems.length} services itemized`,
        errorMsg: undefined,
        voucherNo: undefined,
      };
      return copy;
    });
  };

  const handleAddItem = (rowIndex: number) => {
    addRowItem(rowIndex);
    setExpandedRowKeys(prev => {
      const key = String(rowIndex);
      return prev.includes(key) ? prev : [...prev, key];
    });
  };

  const updateRowItem = (
    rowIndex: number,
    itemIndex: number,
    field: keyof BatchLineItem,
    value: string | number
  ) => {
    setRows(prev => {
      const copy = [...prev];
      const row = copy[rowIndex];
      const items = [...getRowItems(row, billingPeriodDesc)];
      items[itemIndex] = {
        ...items[itemIndex],
        [field]: field === 'description' ? String(value) : Number(value) || 0,
      };
      const totalCredits = items.reduce((sum, it) => sum + (Number(it.credits) || 0), 0);
      copy[rowIndex] = {
        ...row,
        items,
        credits: totalCredits,
        rate: items.length === 1 ? items[0].rate : row.rate,
        messageType: items.length === 1 ? items[0].description : `${items.length} services itemized`,
        errorMsg: undefined,
        voucherNo: undefined,
      };
      return copy;
    });
  };

  const removeRowItem = (rowIndex: number, itemIndex: number) => {
    setRows(prev => {
      const copy = [...prev];
      const row = copy[rowIndex];
      const items = getRowItems(row, billingPeriodDesc);
      if (items.length <= 1) return prev;
      const nextItems = items.filter((_, idx) => idx !== itemIndex);
      const totalCredits = nextItems.reduce((sum, it) => sum + (Number(it.credits) || 0), 0);
      copy[rowIndex] = {
        ...row,
        items: nextItems,
        credits: totalCredits,
        rate: nextItems[0]?.rate ?? row.rate,
        messageType: nextItems.length === 1 ? nextItems[0].description : `${nextItems.length} services itemized`,
        errorMsg: undefined,
        voucherNo: undefined,
      };
      return copy;
    });
  };

  const applyGlobalRate = () => {
    const num = Number(globalRate);
    if (!Number.isFinite(num) || num < 0) {
      setError('Enter a valid non-negative global rate.');
      return;
    }
    setError(null);
    setRows(prev =>
      prev.map(r => {
        if (!r.selected) return r;
        const nextItems = getRowItems(r, billingPeriodDesc).map(it => ({ ...it, rate: num }));
        return { ...r, rate: num, items: nextItems, errorMsg: undefined, voucherNo: undefined };
      })
    );
  };

  const applyGlobalDescription = () => {
    if (!billingPeriodDesc.trim()) {
      setError('Billing description cannot be empty.');
      return;
    }
    const clean = billingPeriodDesc.trim();
    setError(null);
    setRows(prev =>
      prev.map(r => {
        if (!r.selected) return r;
        const items = getRowItems(r, clean);
        const nextItems = items.map((it, idx) => (idx === 0 ? { ...it, description: clean } : it));
        return {
          ...r,
          messageType: nextItems.length === 1 ? clean : `${nextItems.length} services itemized`,
          items: nextItems,
          errorMsg: undefined,
          voucherNo: undefined,
        };
      })
    );
  };

  const handleBillingMonthChange = (value: string) => {
    setBillingMonth(value);
    if (!monthValueToParts(value)) return;
    const description = buildBillingPeriodDescription(value);
    const label = monthValueToLabel(value);
    setBillingPeriodDesc(description);
    setRows(prev =>
      prev.map(r => ({
        ...r,
        billingMonth: label,
        messageType: description,
        voucherNo: undefined,
        status: 'pending',
      }))
    );
  };

  const handleInvoiceDateChange = (value: string) => {
    setInvoiceDate(value);
    setDueDate(value);
    const formatted = formatDateForDisplay(value);
    setRows(prev =>
      prev.map(r => ({ ...r, dueOn: formatted, voucherNo: undefined, status: 'pending' }))
    );
  };

  const handleDownloadSampleCsv = () => {
    try {
      const headers = [
        'Client Name',
        'State Name',
        'State Code',
        'GSTIN',
        'Reference Category',
        'Message Description',
        'Credits Quantity',
        'Rate',
      ];
      const sampleRows = [
        ['ABC Healthcare Pvt Ltd', 'Madhya Pradesh', '23', '', 'Health Clinic', 'Utility Messages', '1000', '0.12'],
        ['ABC Healthcare Pvt Ltd', 'Madhya Pradesh', '23', '', 'Health Clinic', 'Marketing Messages', '2500', '0.85'],
        ['XYZ Dental Clinic', 'Maharashtra', '27', '', 'Dental', 'Authentication Messages', '500', '0.12'],
      ];
      const csvBody = [headers.join(','), ...sampleRows.map(r => r.join(','))].join('\r\n') + '\r\n';
      downloadBlob(csvBody, 'waba_billing_sample_template.csv', 'text/csv;charset=utf-8;');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to download sample CSV.');
    }
  };

  const processCsvFile = (file: File) => {
    try {
      setError(null);

      if (file.size > 2 * 1024 * 1024) {
        setError('CSV file is too large. Keep it under 2 MB.');
        return;
      }

      Papa.parse<Record<string, string>>(file, {
        header: true,
        skipEmptyLines: 'greedy',
        complete: results => {
          try {
            const dataRows = results.data.filter(row => Object.values(row).some(Boolean));
            if (dataRows.length === 0) {
              setError('The CSV file has no data rows.');
              return;
            }

            // Group rows by client name to support multi-line invoices per client!
            const clientGroups = new Map<string, {
              name: string;
              stateName: string;
              stateCode: string;
              gstin: string;
              category: string;
              warning?: string;
              items: Array<{ description: string; credits: number; rate: number }>;
            }>();

            for (const row of dataRows) {
              const rawName = (row['Client Name'] || row['Client'] || row['client_name'] || '').trim();
              if (!rawName) continue;

              const rawStateName = (row['State Name'] || row['State'] || '');
              const rawStateCode = row['State Code'] || row['state_code'] || row['StateCode'] || '';
              const gstin = (row['GSTIN'] || '').trim().toUpperCase();
              const resolvedState = resolveState(rawStateName, rawStateCode, gstin, companySettings);
              const stateCode = resolvedState.stateCode;
              const stateName = resolvedState.stateName;
              const creditsRaw = row['Credits Quantity'] || row['Credits'] || row['Quantity'] || '0';
              const rateRaw = row['Rate'] || row['rate'] || String(companySettings.default_rate ?? 0.365);
              const credits = Number(creditsRaw);
              const rate = Number(rateRaw);
              const safeCredits = Number.isFinite(credits) ? credits : -1;
              const safeRate = Number.isFinite(rate) ? rate : Number(companySettings.default_rate ?? 0.365);
              const category = (row['Reference Category'] || row['Category'] || 'General').trim();
              const description = (row['Message Description'] || row['Description'] || billingPeriodDesc).trim();

              const key = rawName.toLowerCase();
              if (!clientGroups.has(key)) {
                clientGroups.set(key, {
                  name: rawName,
                  stateName,
                  stateCode,
                  gstin,
                  category,
                  warning: resolvedState.warning,
                  items: [{ description, credits: safeCredits, rate: safeRate }],
                });
              } else {
                const group = clientGroups.get(key)!;
                group.items.push({ description, credits: safeCredits, rate: safeRate });
                if (gstin && !group.gstin) group.gstin = gstin;
                if (category !== 'General' && group.category === 'General') group.category = category;
                if (!isValidStateCode(group.stateCode) && isValidStateCode(stateCode)) {
                  group.stateCode = stateCode;
                  group.stateName = stateName;
                  group.warning = resolvedState.warning;
                } else if (!group.warning && resolvedState.warning) {
                  group.warning = resolvedState.warning;
                }
              }
            }

            const groupedEntries = Array.from(clientGroups.values());
            if (groupedEntries.length === 0) {
              setError('No valid client rows were found. Ensure the "Client Name" column is present.');
              return;
            }
            if (groupedEntries.length > MAX_BATCH) {
              setError(`CSV contains ${groupedEntries.length} unique clients. The maximum for one batch is ${MAX_BATCH}.`);
              return;
            }

            const parsedRows = groupedEntries.map((group, index): BatchClientRow => {
              const totalCredits = group.items.reduce((acc, it) => acc + (Number(it.credits) || 0), 0);
              const avgRate = group.items.length > 0 ? group.items[0].rate : Number(companySettings.default_rate ?? 0.365);
              const gstinCheck = validateGstin(group.gstin, group.stateCode);

              let rowError: string | undefined;
              if (!isValidStateCode(group.stateCode)) rowError = `Invalid state code "${group.stateCode}".`;
              else if (group.items.some(it => it.credits < 0 || !Number.isFinite(it.credits))) rowError = 'Credits must be non-negative numbers.';
              else if (group.items.some(it => it.rate < 0 || !Number.isFinite(it.rate))) rowError = 'Rates must be non-negative numbers.';
              else if (totalCredits <= 0) rowError = 'Total credits must be greater than zero.';
              else if (!gstinCheck.valid) rowError = gstinCheck.error;

              const matchedClient = clients.find(
                c => c.name.toLowerCase() === group.name.toLowerCase()
              );

              return {
                selected: true,
                clientId: matchedClient?.id,
                clientName: group.name,
                stateName: group.stateName,
                stateCode: group.stateCode,
                gstin: group.gstin,
                category: group.category,
                messageType: group.items.length === 1 ? group.items[0].description : `${group.items.length} services itemized`,
                credits: Math.max(totalCredits, 0),
                rate: avgRate,
                taxMode: taxModeFor(group.stateCode, companySettings.state_code),
                billingMonth: monthValueToLabel(billingMonth),
                dueOn: formattedInvoiceDate,
                status: rowError ? 'error' : 'pending',
                errorMsg: rowError,
                warningMsg: group.warning,
                items: group.items.map((it, itIdx) => ({
                  id: `csv_it_${index}_${itIdx}_${Date.now()}`,
                  description: it.description,
                  credits: Math.max(it.credits, 0),
                  rate: Math.max(it.rate, 0),
                })),
              };
            });

            setRows(parsedRows);
            setExpandedRowKeys(
              parsedRows
                .map((row, index) => ((row.items?.length || 0) > 1 ? String(index) : null))
                .filter((key): key is string => key !== null)
            );
            const invalidCount = parsedRows.filter(row => row.errorMsg).length;
            if (invalidCount > 0) {
              setError(`${invalidCount} row(s) have validation errors. Fix them before generating.`);
            }
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to process parsed CSV data.');
          }
        },
        error: err => {
          setError(`Failed to parse CSV file: ${err.message}`);
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to read uploaded file.');
    }
  };

  const rowValidationError = (row: BatchClientRow): string | null => {
    const safeRow = normalizeRowForGeneration(row, companySettings);
    if (!safeRow.clientName.trim()) return 'Client name is required.';
    if (!isValidStateCode(safeRow.stateCode)) return `Invalid state code "${safeRow.stateCode}".`;
    const items = getRowItems(safeRow, billingPeriodDesc);
    if (items.some(it => !Number.isFinite(it.credits) || it.credits < 0)) {
      return 'Item credits must be non-negative.';
    }
    if (items.some(it => !Number.isFinite(it.rate) || it.rate < 0)) {
      return 'Item rates must be non-negative.';
    }
    const totalCredits = items.reduce((sum, it) => sum + (Number(it.credits) || 0), 0);
    if (totalCredits <= 0) return 'Credits must be greater than zero.';
    const gstinCheck = validateGstin(safeRow.gstin, safeRow.stateCode);
    if (!gstinCheck.valid) return gstinCheck.error || 'GSTIN is invalid.';
    return null;
  };

  const handleGenerateInvoices = async () => {
    setError(null);
    const selectedRows = rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.selected);

    if (selectedRows.length === 0) {
      setError('Select at least one client to generate invoices.');
      return;
    }
    if (selectedRows.length > MAX_BATCH) {
      setError(`Select no more than ${MAX_BATCH} clients in one batch.`);
      return;
    }

    const invalid: string[] = [];
    for (const { row, index } of selectedRows) {
      const rowError = rowValidationError(row);
      if (rowError) invalid.push(`Row ${index + 1}: ${rowError}`);
    }
    if (invalid.length > 0) {
      setRows(prev =>
        prev.map(row => {
          if (!row.selected) return row;
          const rowError = rowValidationError(row);
          return rowError ? { ...row, status: 'error', errorMsg: rowError } : row;
        })
      );
      setError(invalid.join(' '));
      return;
    }

    setIsGenerating(true);
    try {
      const generated: Invoice[] = [];
      const uniqueVouchers = generateBatchUniquePiNumbers(
        existingInvoices,
        selectedRows.length,
        companySettings.voucher_prefix || 'NRT/PI/',
        invoiceDate,
        companySettings.current_voucher_seq || 242
      );

      selectedRows.forEach(({ row: selectedRow }, batchIndex) => {
        const row = normalizeRowForGeneration(selectedRow, companySettings);
        const voucherNo = uniqueVouchers[batchIndex];
        const hsn = companySettings.default_hsn || '998314';

        // Support multiple line items per client if provided in batch
        const items = (row.items && row.items.length > 0)
          ? row.items.map((it, itemIdx) => ({
              id: `item_bulk_${batchIndex}_${itemIdx}_${Date.now()}`,
              sl_no: itemIdx + 1,
              service_title: 'WhatsApp Business API',
              service_description: it.description || row.messageType || billingPeriodDesc,
              hsn_sac: hsn,
              due_on: formattedInvoiceDate,
              quantity: it.credits,
              rate: it.rate,
              per: 'NOS',
              amount: Number((it.credits * it.rate).toFixed(4)),
            }))
          : [
              {
                id: `item_bulk_${batchIndex}_${Date.now()}`,
                sl_no: 1,
                service_title: 'WhatsApp Business API',
                service_description: row.messageType || billingPeriodDesc,
                hsn_sac: hsn,
                due_on: formattedInvoiceDate,
                quantity: row.credits,
                rate: row.rate,
                per: 'NOS',
                amount: Number((row.credits * row.rate).toFixed(4)),
              },
            ];

        const totals = calculateInvoiceTotals(items, row.taxMode);

        generated.push({
          id: `inv_bulk_${Date.now()}_${batchIndex}`,
          voucher_no: voucherNo,
          invoice_type: 'Proforma Invoice',
          invoice_date: invoiceDate,
          formatted_date: formattedInvoiceDate,
          due_date: dueDate,
          buyer_order_no: voucherNo,
          other_references: row.category,
          client_id: row.clientId,
          buyer_name: row.clientName.trim(),
          buyer_state_name: row.stateName,
          buyer_state_code: row.stateCode,
          buyer_gstin: row.gstin.trim().toUpperCase(),
          tax_mode: row.taxMode,
          items,
          subtotal: totals.subtotal,
          cgst_rate: totals.cgstRate,
          cgst_amount: totals.cgstAmount,
          sgst_rate: totals.sgstRate,
          sgst_amount: totals.sgstAmount,
          igst_rate: totals.igstRate,
          igst_amount: totals.igstAmount,
          round_off: totals.roundOff,
          total_amount: totals.totalAmount,
          total_quantity: totals.totalQuantity,
          amount_in_words: numberToIndianWords(totals.totalAmount),
          billing_month: monthValueToLabel(billingMonth),
          status: 'Sent',
          created_at: new Date().toISOString(),
        });
      });

      const saved = await onSaveInvoicesBatch(generated);
      const finalInvoices = saved.length > 0 ? saved : generated;
      setGeneratedInvoices(finalInvoices);

      const savedByRow = new Map<number, Invoice>();
      selectedRows.forEach(({ index }, batchIndex) => {
        const invoice = finalInvoices[batchIndex];
        if (invoice) savedByRow.set(index, invoice);
      });
      setRows(prev =>
        prev.map((row, index) => {
          const invoice = savedByRow.get(index);
          return invoice
            ? { ...row, voucherNo: invoice.voucher_no, status: 'success', errorMsg: undefined }
            : row;
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error generating batch invoices.');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleDownloadAllZip = async () => {
    if (generatedInvoices.length === 0) return;
    setIsZipping(true);
    setZipProgress('Preparing invoice renders…');
    setError(null);

    try {
      const { generatePdfBlob } = await import('@/lib/pdfGenerator');
      const zip = new JSZip();
      let added = 0;
      const failures: string[] = [];

      await new Promise(resolve => setTimeout(resolve, 50));
      if (document.fonts?.ready) await document.fonts.ready;

      for (let index = 0; index < generatedInvoices.length; index += 1) {
        const invoice = generatedInvoices[index];
        setZipProgress(
          `Rendering PDF ${index + 1} of ${generatedInvoices.length}: ${invoice.buyer_name}…`
        );

        const element = document.getElementById(`bulk-pdf-${index}`);
        if (!element) {
          failures.push(`${invoice.voucher_no}: render container missing`);
          continue;
        }

        try {
          const blob = await generatePdfBlob(element, invoice.voucher_no);
          const cleanBuyer = invoice.buyer_name.replace(/[^a-zA-Z0-9]/g, '_');
          const cleanVoucher = invoice.voucher_no.replace(/[^a-zA-Z0-9]/g, '_');
          zip.file(`Invoice_${cleanVoucher}_${cleanBuyer}.pdf`, blob);
          added += 1;
        } catch (err) {
          failures.push(
            `${invoice.voucher_no}: ${err instanceof Error ? err.message : 'PDF failed'}`
          );
        }
      }

      if (added === 0) {
        throw new Error(failures[0] || 'No PDFs could be generated.');
      }

      setZipProgress('Compressing ZIP archive…');
      const content = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(content);
      const link = document.createElement('a');
      link.href = url;
      link.download = `WABA_Invoices_Batch_${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      setZipProgress(
        failures.length > 0
          ? `Download complete with ${failures.length} failure(s): ${failures[0]}`
          : 'Download complete.'
      );
      setTimeout(() => setZipProgress(''), 5000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate ZIP.');
      setZipProgress('');
    } finally {
      setIsZipping(false);
    }
  };

  const handleDownloadPreviewPdf = async () => {
    if (!previewInvoice) return;
    setError(null);
    try {
      const cleanBuyer = previewInvoice.buyer_name.replace(/[^a-zA-Z0-9]/g, '_');
      const cleanVoucher = previewInvoice.voucher_no.replace(/[^a-zA-Z0-9]/g, '_');
      const { exportElementToPdf } = await import('@/lib/pdfGenerator');
      await exportElementToPdf(
        'modal-invoice-replica',
        `Invoice_${cleanVoucher}_${cleanBuyer}.pdf`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate PDF.');
    }
  };

  const rowIndex = (row: BatchClientRow) => rows.indexOf(row);

  const rowCalc = (row: BatchClientRow) => {
    const items = getRowItems(row, billingPeriodDesc).map((item, itemIndex) => ({
      id: item.id || `row_${itemIndex}`,
      sl_no: itemIndex + 1,
      service_title: 'WhatsApp Business API',
      service_description: item.description,
      hsn_sac: companySettings.default_hsn || '998314',
      due_on: formattedInvoiceDate,
      quantity: Number(item.credits) || 0,
      rate: Number(item.rate) || 0,
      per: 'NOS',
      amount: Number(((Number(item.credits) || 0) * (Number(item.rate) || 0)).toFixed(4)),
    }));
    return calculateInvoiceTotals(items, row.taxMode);
  };

  const selectedTotals = rows.reduce(
    (totals, row) => {
      if (!row.selected) return totals;
      const calc = rowCalc(row);
      totals.credits += calc.totalQuantity;
      totals.tax += calc.cgstAmount + calc.sgstAmount + calc.igstAmount;
      totals.total += calc.totalAmount;
      return totals;
    },
    { credits: 0, tax: 0, total: 0 }
  );

  const errorCount = rows.filter(row => row.selected && rowValidationError(row)).length;

  const selectedRowKeys = rows.reduce<React.Key[]>((keys, row, index) => {
    if (row.selected) keys.push(String(index));
    return keys;
  }, []);

  const stateOptions = INDIAN_STATES.map(state => ({
    label: `${state.name} (${state.code})`,
    value: state.name,
  }));

  const renderItemsEditor = (index: number) => {
    const row = rows[index];
    if (!row) return null;
    const items = getRowItems(row, billingPeriodDesc);

    return (
      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
        <Flex align="center" justify="space-between" gap={8} wrap>
          <Typography.Text strong>Line items ({items.length})</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {'Each line appears separately on this client invoice.'}
          </Typography.Text>
        </Flex>

        <Row gutter={8} style={{ marginTop: 10, marginBottom: 4 }}>
          <Col xs={24} md={10}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>Description</Typography.Text>
          </Col>
          <Col xs={12} md={5}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>Credits</Typography.Text>
          </Col>
          <Col xs={10} md={5}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>Rate (₹)</Typography.Text>
          </Col>
        </Row>

        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          {items.map((item, itemIndex) => (
            <Row gutter={8} key={item.id || itemIndex} align="middle">
              <Col xs={24} md={10}>
                <Input
                  value={item.description}
                  onChange={(event) => updateRowItem(index, itemIndex, 'description', event.target.value)}
                  placeholder="Service description"
                  aria-label={`Line ${itemIndex + 1} description`}
                />
              </Col>
              <Col xs={12} md={5}>
                <InputNumber
                  value={item.credits}
                  min={0}
                  controls={false}
                  onChange={(value) => updateRowItem(index, itemIndex, 'credits', Number(value) || 0)}
                  style={{ width: '100%' }}
                  aria-label={`Line ${itemIndex + 1} credits`}
                />
              </Col>
              <Col xs={10} md={5}>
                <InputNumber
                  value={item.rate}
                  min={0}
                  step={0.0001}
                  precision={4}
                  controls={false}
                  onChange={(value) => updateRowItem(index, itemIndex, 'rate', Number(value) || 0)}
                  style={{ width: '100%' }}
                  aria-label={`Line ${itemIndex + 1} rate`}
                />
              </Col>
              <Col xs={2} md={4} style={{ textAlign: 'right' }}>
                <Tooltip
                  title={items.length <= 1 ? 'At least one line item is required' : 'Remove line item'}
                >
                  <Button
                    danger
                    type="text"
                    icon={<Trash2 size={14} />}
                    disabled={items.length <= 1}
                    onClick={() => removeRowItem(index, itemIndex)}
                    aria-label={`Remove line ${itemIndex + 1}`}
                  />
                </Tooltip>
              </Col>
            </Row>
          ))}
        </Space>

        <Button
          type="dashed"
          block
          icon={<Plus size={14} />}
          onClick={() => handleAddItem(index)}
          style={{ marginTop: 10 }}
        >
          Add line item
        </Button>
      </div>
    );
  };

  const renderTaxTotal = (row: BatchClientRow) => {
    const calc = rowCalc(row);
    return (
      <Space direction="vertical" size={2} style={{ width: '100%' }}>
        {row.taxMode === 'CGST_SGST' ? (
          <>
            <Flex justify="space-between">
              <Typography.Text type="secondary">CGST</Typography.Text>
              <Typography.Text>₹ {calc.cgstAmount.toFixed(2)}</Typography.Text>
            </Flex>
            <Flex justify="space-between">
              <Typography.Text type="secondary">SGST</Typography.Text>
              <Typography.Text>₹ {calc.sgstAmount.toFixed(2)}</Typography.Text>
            </Flex>
          </>
        ) : (
          <Flex justify="space-between">
            <Typography.Text type="secondary">IGST</Typography.Text>
            <Typography.Text>₹ {calc.igstAmount.toFixed(2)}</Typography.Text>
          </Flex>
        )}
        <Divider style={{ margin: '6px 0' }} />
        <Flex justify="space-between">
          <Typography.Text strong>Total</Typography.Text>
          <Typography.Text strong style={{ color: '#c2410c' }}>
            ₹ {calc.totalAmount.toFixed(2)}
          </Typography.Text>
        </Flex>
      </Space>
    );
  };

  const columns: ColumnsType<BatchClientRow> = [
    {
      title: 'Client & reference',
      key: 'client',
      width: 300,
      render: (_, row) => {
        const index = rowIndex(row);
        const rowError = row.errorMsg || rowValidationError(row);
        const gstinWarning = validateGstin(row.gstin, row.stateCode).warning;
        const items = getRowItems(row, billingPeriodDesc);

        return (
          <Space direction="vertical" size={6} style={{ width: '100%' }}>
            <Input
              value={row.clientName}
              onChange={(event) => updateRow(index, 'clientName', event.target.value)}
              aria-label={`Client name row ${index + 1}`}
            />

            <Space size={4} wrap>
              <Tag>{row.category || 'General'}</Tag>
              {row.gstin && (
                <Typography.Text
                  type="secondary"
                  style={{ fontSize: 12 }}
                  copyable={{ text: row.gstin }}
                >
                  GSTIN: {row.gstin}
                </Typography.Text>
              )}
            </Space>

            <Space size={4} wrap>
              <Tag color={row.status === 'success' ? 'green' : rowError ? 'red' : 'default'}>
                {row.status === 'success' ? 'Saved' : rowError ? 'Needs fix' : 'Ready'}
              </Tag>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                PI: {row.voucherNo || previewPiNumbers.get(index) || '—'}
              </Typography.Text>
              <Button
                type="link"
                size="small"
                icon={<Plus size={12} />}
                onClick={() => handleAddItem(index)}
                style={{ paddingInline: 4 }}
              >
                Add item
              </Button>
            </Space>

            {row.warningMsg && (
              <Typography.Text type="warning" style={{ fontSize: 12 }}>
                {row.warningMsg}
              </Typography.Text>
            )}
            {gstinWarning && (
              <Typography.Text type="warning" style={{ fontSize: 12 }}>
                {gstinWarning}
              </Typography.Text>
            )}
            {rowError && (
              <Typography.Text type="danger" style={{ fontSize: 12 }}>
                {rowError}
              </Typography.Text>
            )}
            {items.length > 1 && (
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                {items.length} line items — use the expand arrow to edit.
              </Typography.Text>
            )}
          </Space>
        );
      },
    },
    {
      title: 'State & tax',
      key: 'state',
      width: 210,
      render: (_, row) => {
        const index = rowIndex(row);
        return (
          <Space direction="vertical" size={6} style={{ width: '100%' }}>
            <Select
              value={row.stateName}
              showSearch
              optionFilterProp="label"
              options={stateOptions}
              onChange={(value) => handleStateChange(index, value)}
              style={{ width: '100%' }}
              aria-label={`Buyer state row ${index + 1}`}
            />
            <Tag color={row.taxMode === 'CGST_SGST' ? 'blue' : 'purple'}>
              {row.taxMode === 'CGST_SGST' ? 'CGST + SGST' : 'IGST'}
            </Tag>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              Auto from state code {row.stateCode}
            </Typography.Text>
          </Space>
        );
      },
    },
    {
      title: 'Credits used',
      key: 'credits',
      align: 'right',
      width: 140,
      render: (_, row) => {
        const index = rowIndex(row);
        const items = getRowItems(row, billingPeriodDesc);
        const calc = rowCalc(row);

        if (items.length > 1) {
          return (
            <Space direction="vertical" size={0} align="end">
              <Typography.Text strong>{calc.totalQuantity.toLocaleString()}</Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                {items.length} items
              </Typography.Text>
            </Space>
          );
        }

        return (
          <InputNumber
            value={items[0].credits}
            min={0}
            controls={false}
            onChange={(value) => updateRow(index, 'credits', Number(value) || 0)}
            style={{ width: '100%' }}
            aria-label={`Credits row ${index + 1}`}
          />
        );
      },
    },
    {
      title: 'Rate (₹)',
      key: 'rate',
      align: 'right',
      width: 130,
      render: (_, row) => {
        const index = rowIndex(row);
        const items = getRowItems(row, billingPeriodDesc);

        if (items.length > 1) {
          return <Typography.Text type="secondary">Itemized</Typography.Text>;
        }

        return (
          <InputNumber
            value={items[0].rate}
            min={0}
            step={0.0001}
            precision={4}
            controls={false}
            onChange={(value) => updateRow(index, 'rate', Number(value) || 0)}
            style={{ width: '100%' }}
            aria-label={`Rate row ${index + 1}`}
          />
        );
      },
    },
    {
      title: 'GST breakdown',
      key: 'gst',
      align: 'right',
      width: 150,
      render: (_, row) => {
        const calc = rowCalc(row);
        return row.taxMode === 'CGST_SGST' ? (
          <Space direction="vertical" size={0} align="end">
            <Typography.Text>CGST ₹ {calc.cgstAmount.toFixed(2)}</Typography.Text>
            <Typography.Text>SGST ₹ {calc.sgstAmount.toFixed(2)}</Typography.Text>
          </Space>
        ) : (
          <Typography.Text>IGST ₹ {calc.igstAmount.toFixed(2)}</Typography.Text>
        );
      },
    },
    {
      title: 'Total (₹)',
      key: 'total',
      align: 'right',
      width: 130,
      render: (_, row) => {
        const calc = rowCalc(row);
        return (
          <Typography.Text strong style={{ color: '#0f172a' }}>
            ₹ {calc.totalAmount.toFixed(2)}
          </Typography.Text>
        );
      },
    },
  ];

  const renderMobileRow = (row: BatchClientRow, index: number) => {
    const items = getRowItems(row, billingPeriodDesc);
    const calc = rowCalc(row);
    const rowError = row.errorMsg || rowValidationError(row);
    const gstinWarning = validateGstin(row.gstin, row.stateCode).warning;

    return (
      <Card
        key={index}
        size="small"
        style={{ marginBottom: 12, borderColor: row.selected ? '#fdba74' : undefined }}
      >
        <Flex align="flex-start" gap={8}>
          <Checkbox
            checked={row.selected}
            onChange={() => toggleRowSelect(index)}
            aria-label={`Select ${row.clientName}`}
            style={{ marginTop: 6 }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <Input
              value={row.clientName}
              onChange={(event) => updateRow(index, 'clientName', event.target.value)}
              aria-label={`Client name row ${index + 1}`}
            />
            <Space size={4} wrap style={{ marginTop: 6 }}>
              <Tag>{row.category || 'General'}</Tag>
              {row.gstin && <Tag>GSTIN {row.gstin}</Tag>}
              <Tag color={row.status === 'success' ? 'green' : rowError ? 'red' : 'default'}>
                {row.status === 'success' ? 'Saved' : rowError ? 'Needs fix' : 'Ready'}
              </Tag>
            </Space>
            <Typography.Text type="secondary" style={{ display: 'block', fontSize: 11, marginTop: 4 }}>
              PI: {row.voucherNo || previewPiNumbers.get(index) || '—'}
            </Typography.Text>
          </div>
        </Flex>

        <Divider style={{ margin: '10px 0' }} />

        <Row gutter={[8, 8]}>
          <Col span={16}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>State</Typography.Text>
            <Select
              value={row.stateName}
              showSearch
              optionFilterProp="label"
              options={stateOptions}
              onChange={(value) => handleStateChange(index, value)}
              style={{ width: '100%' }}
            />
          </Col>
          <Col span={8} style={{ display: 'flex', alignItems: 'flex-end' }}>
            <Tag color={row.taxMode === 'CGST_SGST' ? 'blue' : 'purple'}>
              {row.taxMode === 'CGST_SGST' ? 'CGST + SGST' : 'IGST'}
            </Tag>
          </Col>
          <Col span={12}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>Credits</Typography.Text>
            {items.length === 1 ? (
              <InputNumber
                value={items[0].credits}
                min={0}
                controls={false}
                onChange={(value) => updateRow(index, 'credits', Number(value) || 0)}
                style={{ width: '100%' }}
              />
            ) : (
              <Typography.Text strong>
                {calc.totalQuantity.toLocaleString()} ({items.length} items)
              </Typography.Text>
            )}
          </Col>
          <Col span={12}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>Rate (₹)</Typography.Text>
            {items.length === 1 ? (
              <InputNumber
                value={items[0].rate}
                min={0}
                step={0.0001}
                precision={4}
                controls={false}
                onChange={(value) => updateRow(index, 'rate', Number(value) || 0)}
                style={{ width: '100%' }}
              />
            ) : (
              <Typography.Text strong>Itemized</Typography.Text>
            )}
          </Col>
        </Row>

        <div style={{ marginTop: 10 }}>{renderTaxTotal(row)}</div>

        {(row.warningMsg || gstinWarning || rowError) && (
          <Space direction="vertical" size={2} style={{ marginTop: 8, width: '100%' }}>
            {row.warningMsg && (
              <Typography.Text type="warning" style={{ fontSize: 12 }}>{row.warningMsg}</Typography.Text>
            )}
            {gstinWarning && (
              <Typography.Text type="warning" style={{ fontSize: 12 }}>{gstinWarning}</Typography.Text>
            )}
            {rowError && (
              <Typography.Text type="danger" style={{ fontSize: 12 }}>{rowError}</Typography.Text>
            )}
          </Space>
        )}

        <Collapse
          ghost
          size="small"
          style={{ marginTop: 6 }}
          items={[
            {
              key: 'items',
              label: (
                <Space>
                  <Typography.Text>Line items</Typography.Text>
                  <Tag>{items.length}</Tag>
                </Space>
              ),
              children: renderItemsEditor(index),
            },
          ]}
        />
      </Card>
    );
  };

  return (
    <ConfigProvider
      theme={{
        token: { colorPrimary: '#ea580c', borderRadius: 8 },
        components: {
          Table: { headerBg: '#f8fafc', headerColor: '#0f172a' },
        },
      }}
    >
      <div className="space-y-4 sm:space-y-6">
        {error && (
          <Alert
            type="error"
            showIcon
            closable
            message="Please review this batch"
            description={error}
            onClose={() => setError(null)}
          />
        )}

        <Card>
          <Flex align="flex-start" justify="space-between" gap={16} wrap>
            <Space align="start" size={12}>
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-orange-100 text-orange-600">
                <FileSpreadsheet size={22} />
              </div>
              <div>
                <Typography.Title level={4} style={{ margin: 0 }}>
                  Multi-Client Batch Billing
                </Typography.Title>
                <Typography.Text type="secondary">
                  {'Import a CSV or edit the rows below, choose the clients to bill, then generate and download their invoices.'}
                </Typography.Text>
              </div>
            </Space>

            <Space wrap>
              <Tooltip title="Replace the current rows with clients from the Client Directory">
                <Button icon={<RefreshCw size={14} />} onClick={handleSyncClientsFromDirectory}>
                  Sync clients
                </Button>
              </Tooltip>
              <Button icon={<Download size={14} />} onClick={handleDownloadSampleCsv}>
                Sample CSV
              </Button>
              <Upload
                accept=".csv,text/csv"
                showUploadList={false}
                beforeUpload={(file) => {
                  processCsvFile(file);
                  return false;
                }}
              >
                <Button type="primary" icon={<UploadIcon size={14} />}>
                  Upload CSV
                </Button>
              </Upload>
            </Space>
          </Flex>

          <Alert
            style={{ marginTop: 16 }}
            type="info"
            showIcon
            message="How it works"
            description="1. Upload a CSV or edit the rows. 2. Tick the clients you want to bill. 3. Generate invoices, then preview or download PDFs. Voucher numbers are assigned by the server when the batch is saved."
          />

          <Divider />

          <Row gutter={[12, 12]}>
            <Col xs={24} sm={12} xl={5}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>Billing month</Typography.Text>
              <DatePicker
                picker="month"
                value={billingMonth ? dayjs(`${billingMonth}-01`) : null}
                onChange={(value) => handleBillingMonthChange(value ? value.format('YYYY-MM') : '')}
                format="MMMM YYYY"
                allowClear={false}
                style={{ width: '100%' }}
              />
            </Col>

            <Col xs={24} sm={12} xl={7}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>Common description</Typography.Text>
              <Space.Compact style={{ width: '100%' }}>
                <Input
                  value={billingPeriodDesc}
                  onChange={(event) => setBillingPeriodDesc(event.target.value)}
                  placeholder="e.g. WhatsApp API usage for November 2026"
                />
                <Button onClick={applyGlobalDescription}>Apply</Button>
              </Space.Compact>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                Applies to selected clients.
              </Typography.Text>
            </Col>

            <Col xs={24} sm={12} xl={4}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>Global rate (₹)</Typography.Text>
              <Space.Compact style={{ width: '100%' }}>
                <InputNumber
                  value={globalRate === '' ? null : Number(globalRate)}
                  min={0}
                  step={0.0001}
                  onChange={(value) => setGlobalRate(value === null ? '' : String(value))}
                  style={{ width: '100%' }}
                />
                <Button onClick={applyGlobalRate}>Apply</Button>
              </Space.Compact>
            </Col>

            <Col xs={12} sm={6} xl={4}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>Invoice date</Typography.Text>
              <DatePicker
                value={invoiceDate ? dayjs(invoiceDate) : null}
                onChange={(value) => handleInvoiceDateChange(value ? value.format('YYYY-MM-DD') : '')}
                allowClear={false}
                style={{ width: '100%' }}
              />
            </Col>

            <Col xs={12} sm={6} xl={4}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>Due date</Typography.Text>
              <DatePicker
                value={dueDate ? dayjs(dueDate) : null}
                onChange={(value) => setDueDate(value ? value.format('YYYY-MM-DD') : '')}
                allowClear={false}
                style={{ width: '100%' }}
              />
            </Col>
          </Row>
        </Card>

        <Row gutter={[12, 12]}>
          <Col xs={12} lg={6}>
            <Card size="small">
              <Statistic title="Selected clients" value={selectedCount} suffix={`/ ${rows.length}`} />
            </Card>
          </Col>
          <Col xs={12} lg={6}>
            <Card size="small">
              <Statistic title="Total credits" value={selectedTotals.credits} />
            </Card>
          </Col>
          <Col xs={12} lg={6}>
            <Card size="small">
              <Statistic title="Estimated GST" value={selectedTotals.tax} precision={2} prefix="₹" />
            </Card>
          </Col>
          <Col xs={12} lg={6}>
            <Card size="small">
              <Statistic
                title="Estimated total"
                value={selectedTotals.total}
                precision={2}
                prefix="₹"
                valueStyle={{ color: '#c2410c', fontWeight: 700 }}
              />
            </Card>
          </Col>
        </Row>

        <Card
          title={
            <Space wrap>
              <Typography.Text strong>Clients to bill</Typography.Text>
              <Tag>{rows.length} total</Tag>
              {selectedCount > 0 && <Tag color="orange">{selectedCount} selected</Tag>}
              {errorCount > 0 && <Tag color="red">{errorCount} need fixes</Tag>}
            </Space>
          }
          extra={
            <Space wrap>
              <Button onClick={toggleSelectAll}>
                {isAllSelected ? 'Clear selection' : 'Select all'}
              </Button>
              <Button
                type="primary"
                size="large"
                icon={<Play size={16} />}
                loading={isGenerating}
                disabled={selectedCount === 0}
                onClick={handleGenerateInvoices}
              >
                Generate {selectedCount} invoice{selectedCount === 1 ? '' : 's'}
              </Button>
            </Space>
          }
          styles={{ body: { padding: 0 } }}
        >
          {rows.length === 0 ? (
            <Empty
              style={{ padding: 40 }}
              description="No clients loaded. Add clients in the Client Directory or upload a CSV."
            />
          ) : (
            <>
              <div className="hidden lg:block">
                <Table<BatchClientRow>
                  rowKey={(row) => String(rowIndex(row))}
                  columns={columns}
                  dataSource={rows}
                  rowSelection={{
                    selectedRowKeys,
                    preserveSelectedRowKeys: true,
                    onChange: (keys) => {
                      const selected = new Set(keys.map(String));
                      setRows(prev =>
                        prev.map((row, index) => ({
                          ...row,
                          selected: selected.has(String(index)),
                        }))
                      );
                    },
                  }}
                  expandable={{
                    expandedRowKeys,
                    onExpandedRowsChange: (keys) => setExpandedRowKeys([...keys]),
                    expandedRowRender: (row) => renderItemsEditor(rowIndex(row)),
                    rowExpandable: () => true,
                  }}
                  pagination={
                    rows.length > 20
                      ? {
                          pageSize: 20,
                          showSizeChanger: false,
                          showTotal: (total) => `${total} clients`,
                        }
                      : false
                  }
                  scroll={{ x: 1100 }}
                  size="middle"
                />
              </div>

              <div className="lg:hidden" style={{ padding: 12 }}>
                {rows.map((row, index) => renderMobileRow(row, index))}
              </div>
            </>
          )}
        </Card>

        {generatedInvoices.length > 0 && (
          <Card
            title={
              <Space align="start">
                <CheckCircle2 size={20} color="#059669" />
                <div>
                  <Typography.Text strong>
                    Generated {generatedInvoices.length} invoice
                    {generatedInvoices.length === 1 ? '' : 's'}
                  </Typography.Text>
                  <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
                    {'Saved with server-assigned voucher numbers. Download individual PDFs or the full ZIP.'}
                  </Typography.Text>
                </div>
              </Space>
            }
            extra={
              <Button
                type="primary"
                icon={<FolderArchive size={14} />}
                loading={isZipping}
                onClick={handleDownloadAllZip}
              >
                {isZipping ? 'Creating ZIP…' : 'Download all as ZIP'}
              </Button>
            }
          >
            {zipProgress && (
              <Alert type="info" showIcon message={zipProgress} style={{ marginBottom: 12 }} />
            )}

            <List
              grid={{ gutter: 16, xs: 1, sm: 2, xl: 3 }}
              dataSource={generatedInvoices}
              renderItem={(invoice) => (
                <List.Item>
                  <Card
                    size="small"
                    style={{ width: '100%' }}
                    title={<Typography.Text code>{invoice.voucher_no}</Typography.Text>}
                    extra={
                      <Tag color={invoice.tax_mode === 'CGST_SGST' ? 'blue' : 'purple'}>
                        {invoice.tax_mode === 'CGST_SGST' ? 'CGST+SGST' : 'IGST'}
                      </Tag>
                    }
                  >
                    <Typography.Text strong style={{ display: 'block' }}>
                      {invoice.buyer_name}
                    </Typography.Text>
                    <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 4 }}>
                      Credits: {(Number(invoice.total_quantity) || 0).toLocaleString()}
                    </Typography.Text>
                    <Flex justify="space-between" align="center" style={{ marginTop: 8 }}>
                      <Typography.Text type="secondary">Total</Typography.Text>
                      <Typography.Text strong style={{ color: '#c2410c' }}>
                        ₹ {Number(invoice.total_amount).toFixed(2)}
                      </Typography.Text>
                    </Flex>
                    <Button
                      block
                      icon={<Eye size={14} />}
                      onClick={() => setPreviewInvoice(invoice)}
                      style={{ marginTop: 10 }}
                    >
                      View invoice
                    </Button>
                  </Card>
                </List.Item>
              )}
            />
          </Card>
        )}

        <Modal
          open={Boolean(previewInvoice)}
          onCancel={() => setPreviewInvoice(null)}
          width={980}
          style={{ top: 16 }}
          title={
            previewInvoice ? (
              <Space wrap>
                <span>Proforma Invoice</span>
                <Typography.Text code>{previewInvoice.voucher_no}</Typography.Text>
              </Space>
            ) : null
          }
          footer={
            previewInvoice
              ? [
                  <Button key="close" onClick={() => setPreviewInvoice(null)}>Close</Button>,
                  <Button key="print" icon={<Printer size={14} />} onClick={() => window.print()}>
                    Print
                  </Button>,
                  <Button
                    key="pdf"
                    type="primary"
                    icon={<Download size={14} />}
                    onClick={handleDownloadPreviewPdf}
                  >
                    Download PDF
                  </Button>,
                ]
              : null
          }
        >
          {previewInvoice && (
            <div
              style={{
                maxHeight: '72vh',
                overflow: 'auto',
                background: '#f1f5f9',
                padding: 16,
                display: 'flex',
                justifyContent: 'center',
              }}
            >
              <div style={{ background: '#ffffff', padding: 8, boxShadow: '0 1px 4px rgba(15, 23, 42, 0.15)' }}>
                <InvoiceTemplate
                  id="modal-invoice-replica"
                  invoice={previewInvoice}
                  companySettings={companySettings}
                />
              </div>
            </div>
          )}
        </Modal>

        {generatedInvoices.length > 0 && (
          <div
            id="bulk-offscreen-render"
            aria-hidden="true"
            style={{ position: 'absolute', left: '-9999px', top: 0, width: '820px' }}
          >
            {generatedInvoices.map((invoice, index) => (
              <div
                key={invoice.id}
                id={`bulk-pdf-${index}`}
                style={{ width: '820px', backgroundColor: '#ffffff' }}
              >
                <InvoiceTemplate invoice={invoice} companySettings={companySettings} />
              </div>
            ))}
          </div>
        )}
      </div>
    </ConfigProvider>
  );
};

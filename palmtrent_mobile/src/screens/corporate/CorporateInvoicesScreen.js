import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  StatusBar,
  ActivityIndicator,
  Modal,
  Alert,
  RefreshControl
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import * as Print from 'expo-print';
import apiService from '../../services/apiService';

const STATUS_COLORS = {
  draft: { bg: '#f3f4f6', fg: '#374151' },
  sent: { bg: '#eff6ff', fg: '#1d4ed8' },
  overdue: { bg: '#fef2f2', fg: '#b91c1c' },
  paid: { bg: '#ecfdf5', fg: '#047857' },
  cancelled: { bg: '#f3f4f6', fg: '#6b7280' }
};

const money = (invoice, amount) => `${invoice.currency || 'USD'} ${Number(amount || 0).toFixed(2)}`;
const day = (value) => (value ? new Date(value).toLocaleDateString() : '-');
const periodLabel = (invoice) => (invoice.billingPeriod?.start
  ? new Date(invoice.billingPeriod.start).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  : day(invoice.createdAt));

const CorporateInvoicesScreen = ({ navigation }) => {
  const [invoices, setInvoices] = useState([]);
  const [billingHold, setBillingHold] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [printing, setPrinting] = useState(false);

  const loadInvoices = useCallback(async () => {
    try {
      setError('');
      const response = await apiService.getInvoices();
      setInvoices(response.data?.invoices || response.invoices || []);
      setBillingHold(response.data?.billingHold?.active ? response.data.billingHold : null);
    } catch (err) {
      setError(err.message || 'Unable to load invoices.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadInvoices();
  }, [loadInvoices]);

  const onRefresh = () => {
    setRefreshing(true);
    loadInvoices();
  };

  const openInvoice = async (invoice) => {
    setSelected(invoice);
    try {
      const response = await apiService.getInvoiceById(invoice._id);
      if (response.data) setSelected(response.data);
    } catch (err) {
      // Keep the list copy; it already has the line items.
    }
  };

  // Print dialog also offers "Save as PDF" on Android and iOS.
  const printInvoice = async (invoice) => {
    setPrinting(true);
    try {
      const html = await apiService.getInvoiceHtml(invoice._id);
      await Print.printAsync({ html });
    } catch (err) {
      Alert.alert('Invoice', err.message || 'Could not open the invoice for printing.');
    } finally {
      setPrinting(false);
    }
  };

  const outstanding = invoices.filter(invoice => ['sent', 'overdue'].includes(invoice.status));
  const outstandingTotal = outstanding.reduce((sum, invoice) => sum + Number(invoice.amountDue || invoice.total || 0), 0);

  return (
    <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color="#fff" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Invoices</Text>
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#0C2D48" />
          <Text style={styles.muted}>Loading invoices...</Text>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        >
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {billingHold ? (
            <View style={styles.holdBanner}>
              <MaterialIcons name="warning" size={20} color="#b91c1c" />
              <Text style={styles.holdText}>{billingHold.reason || 'An invoice is overdue. New bookings are paused until it is paid.'}</Text>
            </View>
          ) : null}

          <View style={styles.summary}>
            <Text style={styles.summaryLabel}>Outstanding</Text>
            <Text style={styles.summaryValue}>USD {outstandingTotal.toFixed(2)}</Text>
            <Text style={styles.detail}>{outstanding.length} unpaid invoice{outstanding.length === 1 ? '' : 's'}</Text>
          </View>

          {invoices.length === 0 && !error ? (
            <Text style={styles.muted}>No invoices yet. Corporate-credit bookings are billed on one invoice after each month ends.</Text>
          ) : null}

          {invoices.map((invoice) => {
            const colors = STATUS_COLORS[invoice.status] || STATUS_COLORS.draft;
            return (
              <TouchableOpacity key={invoice._id} style={styles.card} onPress={() => openInvoice(invoice)}>
                <View style={styles.cardMain}>
                  <Text style={styles.name}>{invoice.invoiceNumber}</Text>
                  <Text style={styles.detail}>{periodLabel(invoice)} · {(invoice.items || []).length} deliveries</Text>
                  <Text style={styles.detail}>Due {day(invoice.dueDate)}</Text>
                  <View style={[styles.statusBadge, { backgroundColor: colors.bg }]}>
                    <Text style={[styles.statusText, { color: colors.fg }]}>{invoice.status}</Text>
                  </View>
                </View>
                <View style={styles.cardAmount}>
                  <Text style={styles.amount}>{money(invoice, invoice.total)}</Text>
                  <MaterialIcons name="chevron-right" size={22} color="#9ca3af" />
                </View>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      )}

      <Modal visible={Boolean(selected)} transparent animationType="slide" onRequestClose={() => setSelected(null)}>
        <View style={styles.overlay}>
          <View style={styles.sheet}>
            {selected ? (
              <ScrollView>
                <Text style={styles.sheetTitle}>{selected.invoiceNumber}</Text>
                <Text style={styles.sheetHint}>{periodLabel(selected)} · {selected.status}</Text>

                <View style={styles.row}><Text style={styles.rowLabel}>Invoice date</Text><Text style={styles.rowValue}>{day(selected.issuedAt || selected.createdAt)}</Text></View>
                <View style={styles.row}><Text style={styles.rowLabel}>Due date</Text><Text style={styles.rowValue}>{day(selected.dueDate)}</Text></View>
                <View style={styles.row}><Text style={styles.rowLabel}>Subtotal</Text><Text style={styles.rowValue}>{money(selected, selected.subtotal)}</Text></View>
                {Number(selected.taxAmount) > 0 ? (
                  <View style={styles.row}><Text style={styles.rowLabel}>Tax</Text><Text style={styles.rowValue}>{money(selected, selected.taxAmount)}</Text></View>
                ) : null}
                {Number(selected.lateFee) > 0 ? (
                  <View style={styles.row}><Text style={styles.rowLabel}>Late fee</Text><Text style={[styles.rowValue, { color: '#b91c1c' }]}>{money(selected, selected.lateFee)}</Text></View>
                ) : null}
                <View style={styles.row}><Text style={[styles.rowLabel, styles.bold]}>Total</Text><Text style={[styles.rowValue, styles.bold]}>{money(selected, selected.total)}</Text></View>
                {selected.earlyPaymentApplies && !['paid', 'cancelled'].includes(selected.status) ? (
                  <Text style={styles.earlyNote}>
                    Pay {money(selected, selected.amountDue)} by {day(selected.earlyPayment?.deadline)} to save {money(selected, selected.discountAmount)}.
                  </Text>
                ) : null}

                <Text style={styles.label}>Deliveries</Text>
                {(selected.items || []).map((item, index) => (
                  <View key={item._id || index} style={styles.itemRow}>
                    <View style={styles.cardMain}>
                      <Text style={styles.itemRef}>{item.bookingReference}</Text>
                      <Text style={styles.detail}>{day(item.date)} · {item.description}</Text>
                    </View>
                    <Text style={styles.itemAmount}>{money(selected, item.amount)}</Text>
                  </View>
                ))}

                <View style={styles.sheetActions}>
                  <TouchableOpacity style={[styles.sheetBtn, styles.cancelBtn]} onPress={() => setSelected(null)}>
                    <Text style={styles.cancelText}>Close</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[styles.sheetBtn, styles.saveBtn]} onPress={() => printInvoice(selected)} disabled={printing}>
                    {printing ? <ActivityIndicator color="#fff" /> : <Text style={styles.saveText}>Print / Save PDF</Text>}
                  </TouchableOpacity>
                </View>
              </ScrollView>
            ) : null}
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  header: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#0C2D48', paddingHorizontal: 16, paddingVertical: 14 },
  backButton: { padding: 4 },
  headerTitle: { flex: 1, color: '#fff', fontSize: 18, fontWeight: '800', marginLeft: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 },
  content: { padding: 16, gap: 12 },
  muted: { color: '#6b7280', textAlign: 'center', marginTop: 12 },
  error: { color: '#dc2626', marginBottom: 8 },
  holdBanner: { flexDirection: 'row', gap: 8, alignItems: 'center', backgroundColor: '#fef2f2', borderRadius: 12, padding: 12, borderWidth: 1, borderColor: '#fecaca' },
  holdText: { flex: 1, color: '#b91c1c', fontSize: 13, fontWeight: '600' },
  summary: { backgroundColor: '#0C2D48', borderRadius: 14, padding: 16 },
  summaryLabel: { color: '#cbd5e1', fontSize: 12, fontWeight: '700', textTransform: 'uppercase' },
  summaryValue: { color: '#fff', fontSize: 24, fontWeight: '800', marginVertical: 4 },
  card: { backgroundColor: '#fff', borderRadius: 14, padding: 14, flexDirection: 'row', justifyContent: 'space-between', borderWidth: 1, borderColor: '#eef2f7' },
  cardMain: { flex: 1 },
  cardAmount: { alignItems: 'flex-end', justifyContent: 'center' },
  name: { fontSize: 15, fontWeight: '800', color: '#0f172a' },
  detail: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  amount: { fontSize: 15, fontWeight: '800', color: '#0C2D48' },
  statusBadge: { alignSelf: 'flex-start', marginTop: 8, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  statusText: { fontSize: 11, fontWeight: '800', textTransform: 'uppercase' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: '#fff', borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 20, maxHeight: '85%' },
  sheetTitle: { fontSize: 18, fontWeight: '800', color: '#0f172a' },
  sheetHint: { fontSize: 12, color: '#6b7280', marginTop: 4, marginBottom: 12, textTransform: 'capitalize' },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6 },
  rowLabel: { color: '#4b5563', fontSize: 13 },
  rowValue: { color: '#0f172a', fontSize: 13, fontWeight: '600' },
  bold: { fontWeight: '800', fontSize: 15 },
  earlyNote: { backgroundColor: '#ecfdf5', color: '#047857', borderRadius: 10, padding: 10, marginTop: 8, fontSize: 12, fontWeight: '600' },
  label: { fontSize: 13, fontWeight: '700', color: '#374151', marginTop: 16, marginBottom: 6 },
  itemRow: { flexDirection: 'row', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  itemRef: { fontSize: 13, fontWeight: '700', color: '#0f172a' },
  itemAmount: { fontSize: 13, fontWeight: '700', color: '#0C2D48', marginLeft: 8 },
  sheetActions: { flexDirection: 'row', gap: 12, marginTop: 16 },
  sheetBtn: { flex: 1, minHeight: 46, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  cancelBtn: { backgroundColor: '#f3f4f6' },
  cancelText: { color: '#374151', fontWeight: '700' },
  saveBtn: { backgroundColor: '#0C2D48' },
  saveText: { color: '#fff', fontWeight: '700' }
});

export default CorporateInvoicesScreen;

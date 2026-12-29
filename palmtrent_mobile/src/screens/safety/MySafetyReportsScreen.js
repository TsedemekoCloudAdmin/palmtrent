// The reporter's own safety incident reports, their status and Palmtrent's feedback
import React, { useCallback, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  StatusBar,
  ActivityIndicator,
  RefreshControl
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import apiService from '../../services/apiService';

const STATUS_STYLE = {
  open: { label: 'Received', color: '#2563eb', bg: '#dbeafe' },
  acknowledged: { label: 'Under review', color: '#b45309', bg: '#fef3c7' },
  resolved: { label: 'Resolved', color: '#15803d', bg: '#dcfce7' },
  dismissed: { label: 'Closed', color: '#4b5563', bg: '#e5e7eb' }
};

const SEVERITY_COLOR = { low: '#16a34a', medium: '#f59e0b', high: '#f97316', critical: '#dc2626' };

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'open', label: 'Received' },
  { key: 'acknowledged', label: 'Under review' },
  { key: 'resolved', label: 'Resolved' }
];

const typeLabel = (key) => String(key || 'incident').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

const MySafetyReportsScreen = ({ navigation }) => {
  const [reports, setReports] = useState([]);
  const [filter, setFilter] = useState('all');
  const [expanded, setExpanded] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const loadReports = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    setError('');
    try {
      const response = await apiService.getMyIncidents(filter === 'all' ? { limit: 50 } : { status: filter, limit: 50 });
      setReports(response?.data || []);
    } catch (loadError) {
      setError(loadError.message || 'Could not load your reports.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [filter]);

  useFocusEffect(
    useCallback(() => {
      loadReports();
    }, [loadReports])
  );

  const renderReport = (report) => {
    const status = STATUS_STYLE[report.status] || STATUS_STYLE.open;
    const isOpen = expanded === report._id;
    const feedback = report.resolution?.notes;
    return (
      <TouchableOpacity key={report._id} style={styles.card} onPress={() => setExpanded(isOpen ? null : report._id)} activeOpacity={0.8}>
        <View style={styles.cardHeader}>
          <View style={[styles.severityDot, { backgroundColor: SEVERITY_COLOR[report.severity] || '#9ca3af' }]} />
          <Text style={styles.cardTitle}>{typeLabel(report.incidentType)}</Text>
          <View style={[styles.statusBadge, { backgroundColor: status.bg }]}>
            <Text style={[styles.statusText, { color: status.color }]}>{status.label}</Text>
          </View>
        </View>
        <Text style={styles.metaText}>
          {new Date(report.occurredAt || report.createdAt).toLocaleString()}
          {report.shipment?.bookingReference ? ` · ${report.shipment.bookingReference}` : ''}
          {report.anonymous ? ' · Anonymous' : ''}
        </Text>
        <Text style={styles.description} numberOfLines={isOpen ? undefined : 2}>{report.description}</Text>

        {feedback ? (
          <View style={styles.feedbackBox}>
            <MaterialIcons name="forum" size={16} color="#15803d" />
            <Text style={styles.feedbackText}>{feedback}</Text>
          </View>
        ) : null}

        {isOpen && (
          <View style={styles.details}>
            {report.supportTicket?.ticketReference && (
              <Text style={styles.detailText}>Support case: {report.supportTicket.ticketReference} ({report.supportTicket.status})</Text>
            )}
            <Text style={styles.detailText}>Severity: {report.severity}</Text>
            {report.location?.address ? <Text style={styles.detailText}>Location: {report.location.address}</Text> : null}
            {report.attachments?.length ? <Text style={styles.detailText}>{report.attachments.length} photo(s) attached</Text> : null}
            {(report.history || []).map((entry, index) => (
              <Text key={`${entry.status}-${index}`} style={styles.historyText}>
                {new Date(entry.at).toLocaleDateString()} · {(STATUS_STYLE[entry.status] || {}).label || entry.status}
                {entry.note ? ` · ${entry.note}` : ''}
              </Text>
            ))}
            {report.claimGuidance?.eligible && (
              <TouchableOpacity
                style={styles.linkButton}
                onPress={() => navigation.navigate('Dispute', { bookingId: report.claimGuidance.booking || report.booking })}
              >
                <MaterialIcons name="shield" size={16} color="#1e40af" />
                <Text style={styles.linkButtonText}>File an insurance claim for this trip</Text>
              </TouchableOpacity>
            )}
          </View>
        )}
      </TouchableOpacity>
    );
  };

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      <View style={styles.header}>
        <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()}>
          <MaterialIcons name="arrow-back" size={24} color="white" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>My safety reports</Text>
        <TouchableOpacity style={styles.headerAction} onPress={() => navigation.navigate('ReportIncident')}>
          <MaterialIcons name="add" size={24} color="white" />
        </TouchableOpacity>
      </View>

      <View style={styles.filterRow}>
        {FILTERS.map(item => (
          <TouchableOpacity
            key={item.key}
            style={[styles.filterChip, filter === item.key && styles.filterChipActive]}
            onPress={() => setFilter(item.key)}
          >
            <Text style={[styles.filterText, filter === item.key && styles.filterTextActive]}>{item.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color="#F37021" />
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => loadReports(true)} />}
        >
          {error ? <Text style={styles.errorText}>{error}</Text> : null}
          {reports.length === 0 && !error ? (
            <View style={styles.empty}>
              <MaterialIcons name="verified-user" size={48} color="#cbd5e1" />
              <Text style={styles.emptyTitle}>No safety reports yet</Text>
              <Text style={styles.emptyText}>Report accidents, breakdowns, theft, unsafe driving or harassment. For emergencies use SOS.</Text>
              <TouchableOpacity style={styles.primaryButton} onPress={() => navigation.navigate('ReportIncident')}>
                <Text style={styles.primaryButtonText}>Report an incident</Text>
              </TouchableOpacity>
            </View>
          ) : (
            reports.map(renderReport)
          )}
        </ScrollView>
      )}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  header: { backgroundColor: '#0C2D48', flexDirection: 'row', alignItems: 'center', padding: 16, gap: 16 },
  backButton: { padding: 4 },
  headerAction: { marginLeft: 'auto', padding: 4 },
  headerTitle: { color: 'white', fontSize: 20, fontWeight: 'bold' },
  filterRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 16, paddingTop: 12 },
  filterChip: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6, backgroundColor: 'white' },
  filterChipActive: { backgroundColor: '#0C2D48', borderColor: '#0C2D48' },
  filterText: { fontSize: 13, color: '#374151' },
  filterTextActive: { color: 'white', fontWeight: '600' },
  content: { padding: 16, paddingBottom: 32 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  card: { backgroundColor: 'white', borderRadius: 12, padding: 14, marginBottom: 12, borderWidth: 1, borderColor: '#e5e7eb' },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  severityDot: { width: 10, height: 10, borderRadius: 5 },
  cardTitle: { flex: 1, fontSize: 16, fontWeight: '600', color: '#1f2937' },
  statusBadge: { borderRadius: 10, paddingHorizontal: 8, paddingVertical: 3 },
  statusText: { fontSize: 12, fontWeight: '600' },
  metaText: { fontSize: 12, color: '#6b7280', marginTop: 4 },
  description: { fontSize: 14, color: '#374151', marginTop: 8, lineHeight: 20 },
  feedbackBox: { flexDirection: 'row', gap: 6, backgroundColor: '#f0fdf4', borderRadius: 8, padding: 10, marginTop: 10 },
  feedbackText: { flex: 1, fontSize: 13, color: '#166534', lineHeight: 18 },
  details: { marginTop: 10, borderTopWidth: 1, borderTopColor: '#f3f4f6', paddingTop: 10, gap: 4 },
  detailText: { fontSize: 13, color: '#4b5563' },
  historyText: { fontSize: 12, color: '#6b7280' },
  linkButton: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 },
  linkButtonText: { color: '#1e40af', fontWeight: '600', fontSize: 13 },
  errorText: { color: '#b91c1c', marginBottom: 12 },
  empty: { alignItems: 'center', paddingVertical: 48, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 17, fontWeight: '600', color: '#1f2937', marginTop: 12 },
  emptyText: { fontSize: 14, color: '#6b7280', textAlign: 'center', marginTop: 6, lineHeight: 20 },
  primaryButton: { backgroundColor: '#F37021', borderRadius: 10, paddingHorizontal: 20, paddingVertical: 12, marginTop: 16 },
  primaryButtonText: { color: 'white', fontWeight: '600', fontSize: 15 }
});

export default MySafetyReportsScreen;

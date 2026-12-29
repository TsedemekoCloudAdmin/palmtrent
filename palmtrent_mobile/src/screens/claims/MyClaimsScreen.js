import React, { useState, useCallback, useMemo } from 'react';
import {
  View, Text, TouchableOpacity, FlatList, StyleSheet, StatusBar,
  ActivityIndicator, RefreshControl
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import { useFocusEffect } from '@react-navigation/native';
import apiService from '../../services/apiService';
import {
  statusInfo, isDispute, needsReply, caseTitle, bookingReference,
  headlineAmount, formatDate, CLOSED_STATUSES
} from './claimStatus';

const PAGE_SIZE = 25;

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'insurance', label: 'Insurance claims' },
  { key: 'dispute', label: 'Disputes' },
  { key: 'action', label: 'Needs reply' },
  { key: 'closed', label: 'Closed' }
];

const matchesFilter = (claim, filter) => {
  switch (filter) {
    case 'insurance': return !isDispute(claim);
    case 'dispute': return isDispute(claim);
    case 'action': return needsReply(claim);
    case 'closed': return CLOSED_STATUSES.includes(claim.status);
    default: return true;
  }
};

const MyClaimsScreen = ({ navigation, route }) => {
  const bookingId = route?.params?.bookingId;
  const [claims, setClaims] = useState([]);
  const [filter, setFilter] = useState(route?.params?.filter || 'all');
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (nextPage = 1) => {
    try {
      setError('');
      const response = await apiService.getMyClaims({ page: nextPage, limit: PAGE_SIZE });
      const list = response?.data?.claims || [];
      setClaims((prev) => (nextPage === 1 ? list : [...prev, ...list.filter((c) => !prev.some((p) => p._id === c._id))]));
      setPage(nextPage);
      setPages(response?.data?.pagination?.pages || 1);
    } catch (e) {
      setError(e.message || 'Could not load your claims and disputes.');
    } finally {
      setLoading(false);
      setRefreshing(false);
      setLoadingMore(false);
    }
  }, []);

  // Reload whenever the screen regains focus (e.g. after replying on a case)
  useFocusEffect(useCallback(() => { load(1); }, [load]));

  const onRefresh = () => { setRefreshing(true); load(1); };
  // Only offered when scoped to a booking; the form explains uninsured bookings
  const openFileClaim = () => navigation.navigate('FileInsuranceClaim', { bookingId });
  const onEndReached = () => {
    if (loadingMore || loading || page >= pages) return;
    setLoadingMore(true);
    load(page + 1);
  };

  const scoped = useMemo(() => (
    bookingId ? claims.filter((c) => (c.booking?._id || c.booking) === bookingId) : claims
  ), [claims, bookingId]);
  const visible = useMemo(() => scoped.filter((c) => matchesFilter(c, filter)), [scoped, filter]);
  const actionCount = useMemo(() => scoped.filter(needsReply).length, [scoped]);

  const renderItem = ({ item }) => {
    const info = statusInfo(item);
    const amount = headlineAmount(item);
    const reference = bookingReference(item);
    const againstMe = item.viewerRole === 'respondent';
    return (
      <TouchableOpacity
        style={[styles.card, needsReply(item) && styles.cardAction]}
        onPress={() => navigation.navigate('ClaimDetail', { claimId: item._id })}
        accessibilityRole="button"
        accessibilityLabel={`${caseTitle(item)}, ${info.label}`}
      >
        <View style={styles.cardTop}>
          <View style={[styles.typeIcon, { backgroundColor: isDispute(item) ? '#fef3c7' : '#ede9fe' }]}>
            <MaterialIcons name={isDispute(item) ? 'gavel' : 'shield'} size={18} color={isDispute(item) ? '#b45309' : '#6d28d9'} />
          </View>
          <View style={styles.cardTitleWrap}>
            <Text style={styles.cardTitle} numberOfLines={1}>{caseTitle(item)}</Text>
            <Text style={styles.cardRef}>{item.claimReference}{reference ? `  ·  Booking ${reference}` : ''}</Text>
          </View>
        </View>

        <View style={styles.cardMiddle}>
          <View style={[styles.statusPill, { backgroundColor: info.bg }]}>
            <MaterialIcons name={info.icon} size={14} color={info.color} />
            <Text style={[styles.statusText, { color: info.color }]}>{info.label}</Text>
          </View>
          {againstMe && (
            <View style={styles.rolePill}>
              <Text style={styles.roleText}>Filed against you</Text>
            </View>
          )}
        </View>

        <View style={styles.cardBottom}>
          <Text style={styles.amount}>{amount ? `${amount.label}: ${amount.value}` : ' '}</Text>
          <Text style={styles.updated}>Updated {formatDate(item.updatedAt || item.createdAt)}</Text>
        </View>

        {needsReply(item) && (
          <View style={styles.actionRow}>
            <MaterialIcons name="reply" size={16} color="#c2410c" />
            <Text style={styles.actionText}>
              {item.viewerRole === 'respondent' ? 'Palmtrent asked for more information' : 'Palmtrent needs more information from you'}
            </Text>
          </View>
        )}
      </TouchableOpacity>
    );
  };

  const renderEmpty = () => {
    if (loading) return null;
    if (error) {
      return (
        <View style={styles.empty}>
          <MaterialIcons name="cloud-off" size={48} color="#94a3b8" />
          <Text style={styles.emptyTitle}>Could not load your cases</Text>
          <Text style={styles.emptyText}>{error}</Text>
          <TouchableOpacity style={styles.retryBtn} onPress={() => { setLoading(true); load(1); }}>
            <Text style={styles.retryText}>Try again</Text>
          </TouchableOpacity>
        </View>
      );
    }
    return (
      <View style={styles.empty}>
        <MaterialIcons name="fact-check" size={48} color="#94a3b8" />
        <Text style={styles.emptyTitle}>
          {filter === 'all' ? 'No claims or disputes' : 'Nothing here'}
        </Text>
        <Text style={styles.emptyText}>
          {filter === 'all'
            ? 'Claims you file and disputes about your jobs will show here. To report a problem, open the booking and tap "Report an Issue".'
            : 'No cases match this filter.'}
        </Text>
        {bookingId && filter !== 'dispute' && filter !== 'closed' ? (
          <TouchableOpacity style={styles.retryBtn} onPress={openFileClaim}>
            <Text style={styles.retryText}>File an insurance claim</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} accessibilityLabel="Back">
          <MaterialIcons name="arrow-back" size={24} color="#fff" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>My claims & disputes</Text>
        {bookingId ? (
          <TouchableOpacity onPress={openFileClaim} accessibilityLabel="File an insurance claim for this booking">
            <MaterialIcons name="add-circle-outline" size={24} color="#fff" />
          </TouchableOpacity>
        ) : (
          <View style={{ width: 24 }} />
        )}
      </View>

      <View style={styles.filters}>
        <FlatList
          horizontal
          data={FILTERS}
          keyExtractor={(f) => f.key}
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterRow}
          renderItem={({ item: f }) => {
            const active = filter === f.key;
            return (
              <TouchableOpacity
                style={[styles.filterChip, active && styles.filterChipActive]}
                onPress={() => setFilter(f.key)}
              >
                <Text style={[styles.filterText, active && styles.filterTextActive]}>
                  {f.label}{f.key === 'action' && actionCount ? ` (${actionCount})` : ''}
                </Text>
              </TouchableOpacity>
            );
          }}
        />
      </View>

      {bookingId && (
        <View style={styles.scopeBar}>
          <Text style={styles.scopeText}>Showing cases for one booking</Text>
          <TouchableOpacity onPress={() => navigation.setParams({ bookingId: undefined })}>
            <Text style={styles.scopeClear}>Show all</Text>
          </TouchableOpacity>
        </View>
      )}

      {loading && !refreshing ? (
        <View style={styles.center}><ActivityIndicator size="large" color="#0C2D48" /></View>
      ) : (
        <FlatList
          data={error ? [] : visible}
          keyExtractor={(item) => item._id}
          renderItem={renderItem}
          contentContainerStyle={styles.list}
          ListEmptyComponent={renderEmpty}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
          onEndReached={onEndReached}
          onEndReachedThreshold={0.4}
          ListFooterComponent={loadingMore ? <ActivityIndicator style={{ marginVertical: 16 }} color="#0C2D48" /> : null}
        />
      )}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f1f5f9' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#0C2D48', paddingHorizontal: 16, paddingVertical: 14 },
  headerTitle: { color: '#fff', fontSize: 18, fontWeight: '800' },
  filters: { backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#e2e8f0' },
  filterRow: { paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  filterChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, backgroundColor: '#f1f5f9', marginRight: 8 },
  filterChipActive: { backgroundColor: '#0C2D48' },
  filterText: { color: '#334155', fontWeight: '700', fontSize: 13 },
  filterTextActive: { color: '#fff' },
  scopeBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8, backgroundColor: '#e0f2fe' },
  scopeText: { color: '#075985', fontWeight: '600', fontSize: 13 },
  scopeClear: { color: '#0C2D48', fontWeight: '800', fontSize: 13 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  list: { padding: 16, flexGrow: 1 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 14, marginBottom: 12, borderWidth: 1, borderColor: '#e2e8f0' },
  cardAction: { borderColor: '#fdba74', borderWidth: 1.5 },
  cardTop: { flexDirection: 'row', alignItems: 'center' },
  typeIcon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center', marginRight: 10 },
  cardTitleWrap: { flex: 1 },
  cardTitle: { fontSize: 15, fontWeight: '800', color: '#0f172a', textTransform: 'capitalize' },
  cardRef: { fontSize: 12, color: '#64748b', marginTop: 2 },
  cardMiddle: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', marginTop: 10, gap: 6 },
  statusPill: { flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, marginRight: 6 },
  statusText: { fontWeight: '800', fontSize: 12 },
  rolePill: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, backgroundColor: '#f1f5f9' },
  roleText: { fontWeight: '700', fontSize: 12, color: '#475569' },
  cardBottom: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 },
  amount: { fontSize: 13, fontWeight: '700', color: '#0f172a' },
  updated: { fontSize: 12, color: '#64748b' },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: '#ffedd5' },
  actionText: { color: '#c2410c', fontWeight: '700', fontSize: 13 },
  empty: { alignItems: 'center', paddingTop: 60, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 17, fontWeight: '800', color: '#0f172a', marginTop: 12 },
  emptyText: { fontSize: 14, color: '#64748b', textAlign: 'center', marginTop: 6, lineHeight: 20 },
  retryBtn: { marginTop: 16, backgroundColor: '#F37021', paddingHorizontal: 20, paddingVertical: 10, borderRadius: 12 },
  retryText: { color: '#fff', fontWeight: '800' }
});

export default MyClaimsScreen;

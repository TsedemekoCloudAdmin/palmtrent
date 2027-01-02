import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  StatusBar,
  Dimensions,
  ActivityIndicator,
  RefreshControl,
  Alert
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import useAuth from '../hook/useAuth';
import apiService from '../services/apiService';
import { missingVerificationDocuments } from '../utils/transporterVerification';

const { width } = Dimensions.get('window');

const isUserVerifiedForJobs = (user) => (
  user?.isVerified ||
  user?.verification?.isVerified ||
  ['approved', 'verified'].includes(user?.verification?.status)
);

const isUsableSubscription = (subscription) => {
  if (!subscription || subscription.status !== 'active') return false;
  const paymentStatus = subscription.payment?.status || 'pending';
  if (!['paid', 'waived', 'not_required'].includes(paymentStatus)) return false;
  if (subscription.currentPeriodEnd && new Date(subscription.currentPeriodEnd) < new Date()) return false;
  return true;
};

const AvailableJobsScreen = ({ navigation, onNavigate }) => {
  const { user, refreshUser } = useAuth();
  const [selectedFilter, setSelectedFilter] = useState('all');
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [subscription, setSubscription] = useState(null);
  const [subscriptionLoading, setSubscriptionLoading] = useState(true);
  const [selectedBatch, setSelectedBatch] = useState([]); // courier booking ids
  const [batchAccepting, setBatchAccepting] = useState(false);
  const [vehicles, setVehicles] = useState([]);
  const [batchVehicleId, setBatchVehicleId] = useState(null);

  const transporterVerified = isUserVerifiedForJobs(user);
  const hasActiveSubscription = isUsableSubscription(subscription);
  const accessBlocker = !transporterVerified
    ? (missingVerificationDocuments(user).length
      ? 'Upload your verification documents. Palmtrent must approve them before you can accept jobs.'
      : 'Your transporter verification must be approved before you can accept jobs.')
    : subscriptionLoading
      ? 'Checking your subscription before accepting jobs.'
      : !hasActiveSubscription
        ? 'An active paid transporter subscription is required before you can accept jobs.'
        : '';
  // Where the user goes to clear the blocker (verification submission or a
  // subscription plan). A submitted verification awaiting review has no action.
  // New accounts start as "pending" with nothing uploaded, so missing documents win
  const documentsMissing = missingVerificationDocuments(user).length > 0;
  const verificationPending = !documentsMissing && ['pending', 'submitted', 'under_review'].includes(user?.verification?.status);
  const accessAction = !transporterVerified
    ? (verificationPending ? null : { screen: 'TransporterVerification', label: 'Submit verification documents' })
    : (!subscriptionLoading && !hasActiveSubscription)
      ? { screen: 'SubscriptionOnboarding', label: 'Choose a subscription plan' }
      : null;

  const fetchSubscription = useCallback(async () => {
    try {
      setSubscriptionLoading(true);
      const response = await apiService.getMySubscription();
      setSubscription(response.data || null);
    } catch (err) {
      console.warn('Subscription status load failed:', err.message);
      setSubscription(null);
    } finally {
      setSubscriptionLoading(false);
    }
  }, []);

  const fetchJobs = useCallback(async () => {
    try {
      setError(null);
      const response = await apiService.get('/transporter/available-jobs');

      if (response.success && response.data) {
        // Transform API data to match UI structure
        const transformedJobs = response.data.map(job => {
          const earnings = job.transporterEarnings
            ?? job.pricing?.feeAllocation?.transporter?.amount
            ?? job.pricing?.totals?.transporterTotal
            ?? job.amount
            ?? 0;
          return {
            id: job._id,
            bookingReference: job.bookingReference || job._id,
            route: {
              from: job.route?.pickup?.address || job.route?.pickup?.city || job.origin || 'Unknown',
              to: job.route?.delivery?.address || job.route?.delivery?.city || job.destination || 'Unknown'
            },
            distance: job.route?.distance || 0,
            duration: job.route?.estimatedDuration || '',
            cargo: job.cargoDetails?.description || `${job.cargoDetails?.weight || 0} kg cargo`,
            earnings,
            shipper: {
              name: job.shipper?.fullName || job.shipper?.name || 'Shipper',
              rating: job.shipper?.rating?.average || 0,
              trips: job.shipper?.rating?.count || 0
            },
            pickup: {
              date: formatPickupDate(job.route?.pickup?.date),
              time: job.route?.pickup?.timeWindow || 'Flexible'
            },
            payment: job.payment?.method || 'digital',
            expiresIn: calculateExpiresIn(job.createdAt),
            recommended: earnings > 300,
            returnLoads: 0,
            cargoDetails: job.cargoDetails,
            insurance: job.insurance,
            isCourier: job.isCourier || job.serviceType === 'courier_delivery',
            pickupPoint: job.pickupPoint || job.route?.pickup?.address || job.origin || '',
            weight: job.cargoDetails?.weight || 0,
            rawData: job
          };
        });
        setJobs(transformedJobs);
      } else {
        setJobs([]);
      }
    } catch (err) {
      console.error('Error fetching jobs:', err);
      setError(err.message || 'Failed to load jobs');
      setJobs([]);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  const fetchVehicles = useCallback(async () => {
    try {
      const response = await apiService.getMyVehicles();
      setVehicles(response.data || []);
    } catch (err) {
      setVehicles([]);
    }
  }, []);

  useEffect(() => {
    fetchJobs();
    fetchSubscription();
    fetchVehicles();
  }, [fetchJobs, fetchSubscription, fetchVehicles]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    fetchJobs();
    fetchSubscription();
    // Pick up a verification approval without restarting the app.
    if (!transporterVerified && refreshUser) refreshUser();
  }, [fetchJobs, fetchSubscription, transporterVerified, refreshUser]);

  const formatPickupDate = (dateStr) => {
    if (!dateStr) return 'Flexible';
    const date = new Date(dateStr);
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    if (date.toDateString() === today.toDateString()) return 'Today';
    if (date.toDateString() === tomorrow.toDateString()) return 'Tomorrow';
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  };

  const calculateExpiresIn = (createdAt) => {
    if (!createdAt) return 60;
    const created = new Date(createdAt);
    const expiryTime = new Date(created.getTime() + 24 * 60 * 60 * 1000); // 24 hours
    const now = new Date();
    const minutesLeft = Math.max(0, Math.floor((expiryTime - now) / (1000 * 60)));
    return minutesLeft > 60 ? Math.floor(minutesLeft / 60) + 'h' : minutesLeft;
  };

  const navigateTo = (screen, params = {}) => {
    if (onNavigate) {
      onNavigate(screen, params);
    } else if (navigation) {
      navigation.navigate(screen, params);
    }
  };

  const filteredJobs = jobs.filter(job => {
    if (selectedFilter === 'all') return true;
    if (selectedFilter === 'courier') return job.isCourier;
    if (selectedFilter === 'today') return job.pickup.date === 'Today';
    if (selectedFilter === 'recommended') return job.recommended;
    if (selectedFilter === 'high_pay') return job.earnings >= 350;
    return true;
  });

  const courierJobs = jobs.filter(j => j.isCourier);
  const filters = [
    { id: 'all', label: 'All Jobs', count: jobs.length },
    { id: 'courier', label: 'Courier (batch)', count: courierJobs.length, icon: 'local-shipping' },
    { id: 'recommended', label: 'Recommended', count: jobs.filter(j => j.recommended).length, icon: 'star' },
    { id: 'today', label: 'Today', count: jobs.filter(j => j.pickup.date === 'Today').length },
    { id: 'high_pay', label: 'High Pay', count: jobs.filter(j => j.earnings >= 350).length, icon: 'attach-money' }
  ];

  const depotKey = (j) => String(j?.pickupPoint || '').trim().toLowerCase();
  const vehicleCapacityKg = (v) => {
    const value = Number(v?.capacity?.weight?.value || 0);
    return v?.capacity?.weight?.unit === 'tonnes' ? value * 1000 : value;
  };
  // The run's capacity = chosen vehicle, else the transporter's largest vehicle.
  const batchVehicle = vehicles.find(v => v._id === batchVehicleId) || null;
  const batchCapacityKg = batchVehicle
    ? vehicleCapacityKg(batchVehicle)
    : vehicles.reduce((max, v) => Math.max(max, vehicleCapacityKg(v)), 0);
  const batchWeightKg = jobs.filter(j => selectedBatch.includes(j.id)).reduce((sum, j) => sum + Number(j.weight || 0), 0);
  const overCapacity = batchCapacityKg > 0 && batchWeightKg > batchCapacityKg;

  const toggleBatchSelect = (job) => {
    setSelectedBatch(prev => {
      if (prev.includes(job.id)) return prev.filter(id => id !== job.id);
      // A run must come from one depot — block mixing.
      const firstSelected = jobs.find(j => prev.includes(j.id));
      if (firstSelected && depotKey(firstSelected) !== depotKey(job)) {
        Alert.alert('Same depot only', `A run must depart from one depot. These jobs leave from "${firstSelected.pickupPoint || 'a depot'}". Finish or clear that run before picking jobs from another depot.`);
        return prev;
      }
      // Block exceeding the carrying vehicle's weight.
      const prospective = batchWeightKg + Number(job.weight || 0);
      if (batchCapacityKg > 0 && prospective > batchCapacityKg) {
        Alert.alert('Vehicle full', `Adding this parcel (${job.weight || 0}kg) would make the run ${prospective}kg, over your ${batchVehicle ? 'selected' : 'largest'} vehicle capacity of ${batchCapacityKg}kg. Pick a bigger vehicle or leave it for another run.`);
        return prev;
      }
      return [...prev, job.id];
    });
  };

  const acceptBatch = async () => {
    if (accessBlocker) { Alert.alert('Action Required', accessBlocker); return; }
    if (selectedBatch.length === 0) return;
    if (overCapacity) {
      Alert.alert('Vehicle full', `The selected run is ${batchWeightKg}kg, over your vehicle capacity of ${batchCapacityKg}kg. Remove some parcels or pick a larger vehicle.`);
      return;
    }
    setBatchAccepting(true);
    try {
      const response = await apiService.acceptCourierBatch(selectedBatch, batchVehicleId || undefined);
      if (response.success) {
        Alert.alert('Batch accepted', `You took ${response.data?.accepted || selectedBatch.length} courier deliveries as one run. Pick the parcels up from the depot together.`);
        setSelectedBatch([]);
        await fetchJobs();
      } else {
        Alert.alert('Batch', response.message || 'Could not accept the selected jobs.');
      }
    } catch (err) {
      Alert.alert('Batch', err.message || 'Could not accept the selected jobs.');
    } finally {
      setBatchAccepting(false);
    }
  };

  const handleAcceptJob = async (job) => {
    try {
      if (accessBlocker) {
        Alert.alert('Action Required', accessBlocker);
        return;
      }

      Alert.alert(
        'Accept Job',
        `Are you sure you want to accept this job?\n\nRoute: ${job.route.from} → ${job.route.to}\nEarnings: $${job.earnings}`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Accept',
            onPress: async () => {
              try {
                const response = await apiService.post(`/transporter/jobs/${job.id}/accept`);
                if (response.success) {
                  Alert.alert('Success', 'Job accepted successfully!', [
                    { text: 'OK', onPress: () => navigateTo('JobAccepted', { job: response.data }) }
                  ]);
                  fetchJobs(); // Refresh the list
                } else {
                  Alert.alert('Error', response.message || 'Failed to accept job');
                }
              } catch (err) {
                Alert.alert('Error', err.message || 'Failed to accept job');
              }
            }
          }
        ]
      );
    } catch (err) {
      Alert.alert('Error', err.message);
    }
  };

  const handleViewDetails = (job) => {
    navigateTo('JobDetails', { job: job.rawData || job, jobId: job.id });
  };

  const handleViewRouteMap = (job) => {
    navigateTo('JobDetails', { job: job.rawData || job, jobId: job.id, focus: 'route' });
  };

  if (loading) {
    return (
      <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
        <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
        <View style={styles.header}>
          <Text style={styles.headerTitle}>Available Jobs</Text>
        </View>
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#0C2D48" />
          <Text style={styles.loadingText}>Loading available jobs...</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />

      {/* Header */}
      <View style={styles.header}>
        <View>
          <Text style={styles.headerTitle}>Available Jobs</Text>
          <Text style={styles.headerSubtitle}>{jobs.length} jobs in your area</Text>
        </View>
        <TouchableOpacity onPress={onRefresh} style={styles.refreshButton}>
          <MaterialIcons name="refresh" size={24} color="white" />
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.scrollView}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={['#0C2D48']} />
        }
      >
        {/* Quick Stats */}
        <View style={styles.section}>
          <View style={styles.statsCard}>
            <View style={styles.statItem}>
              <Text style={[styles.statNumber, styles.blueText]}>{jobs.length}</Text>
              <Text style={styles.statLabel}>Available</Text>
            </View>
            <View style={[styles.statItem, styles.statDivider]}>
              <Text style={[styles.statNumber, styles.greenText]}>
                ${jobs.reduce((sum, j) => sum + (Number(j.earnings) || 0), 0).toLocaleString()}
              </Text>
              <Text style={styles.statLabel}>Potential</Text>
            </View>
            <View style={styles.statItem}>
              <Text style={[styles.statNumber, styles.orangeText]}>
                {jobs.filter(j => j.pickup.date === 'Today').length}
              </Text>
              <Text style={styles.statLabel}>Today</Text>
            </View>
          </View>
        </View>

        {/* Filters */}
        <View style={styles.section}>
          <ScrollView 
            horizontal 
            showsHorizontalScrollIndicator={false}
            style={styles.filtersContainer}
            contentContainerStyle={styles.filtersContent}
          >
            {filters.map((filter) => (
              <FilterChip
                key={filter.id}
                label={filter.label}
                active={selectedFilter === filter.id}
                count={filter.count}
                icon={filter.icon}
                onPress={() => setSelectedFilter(filter.id)}
              />
            ))}
          </ScrollView>
        </View>

        {/* Jobs List */}
        <View style={styles.section}>
          {accessBlocker ? (
            <TouchableOpacity
              style={styles.accessNotice}
              activeOpacity={0.8}
              disabled={!accessAction}
              onPress={() => accessAction && navigation?.navigate(accessAction.screen)}
            >
              <MaterialIcons
                name={transporterVerified ? 'workspace-premium' : 'verified-user'}
                size={22}
                color="#0C2D48"
              />
              <Text style={styles.accessNoticeText}>
                {accessBlocker}
                {accessAction ? `\n${accessAction.label} ›` : ''}
              </Text>
            </TouchableOpacity>
          ) : null}
          {filteredJobs.length > 0 ? (
            <View style={styles.jobsList}>
              {filteredJobs.map((job) => (
                <JobCard
                  key={job.id}
                  job={job}
                  onAccept={() => handleAcceptJob(job)}
                  onViewDetails={() => handleViewDetails(job)}
                  onViewMap={() => handleViewRouteMap(job)}
                  accessBlocker={accessBlocker}
                  batchSelectable={job.isCourier}
                  batchSelected={selectedBatch.includes(job.id)}
                  onToggleBatch={() => toggleBatchSelect(job)}
                />
              ))}
            </View>
          ) : (
            <View style={styles.emptyState}>
              <MaterialIcons name="inventory" size={64} color="#d1d5db" />
              <Text style={styles.emptyTitle}>No jobs match your filters</Text>
              <Text style={styles.emptySubtitle}>Try adjusting your filters to see more jobs</Text>
              <TouchableOpacity 
                style={styles.clearFiltersButton}
                onPress={() => setSelectedFilter('all')}
              >
                <Text style={styles.clearFiltersText}>Clear Filters</Text>
              </TouchableOpacity>
            </View>
          )}
        </View>

        {/* Reduced bottom padding */}
        <View style={styles.bottomPadding} />
      </ScrollView>

      {selectedBatch.length > 0 && (
        <View style={styles.batchBar}>
          {vehicles.length > 0 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.batchVehicles} contentContainerStyle={{ gap: 8 }}>
              {vehicles.map(v => {
                const cap = vehicleCapacityKg(v);
                const selected = batchVehicleId === v._id;
                return (
                  <TouchableOpacity
                    key={v._id}
                    style={[styles.vehChip, selected && styles.vehChipActive]}
                    onPress={() => setBatchVehicleId(selected ? null : v._id)}
                  >
                    <Text style={[styles.vehChipText, selected && styles.vehChipTextActive]}>
                      {v.registrationNumber || v.make || 'Vehicle'}{cap ? ` · ${cap}kg` : ''}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          )}
          <View style={styles.batchBarRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.batchBarTitle}>
                {selectedBatch.length} {selectedBatch.length === 1 ? 'delivery' : 'deliveries'} · {batchWeightKg}kg{batchCapacityKg ? ` / ${batchCapacityKg}kg` : ''}
              </Text>
              <Text style={[styles.batchBarHint, overCapacity && styles.batchBarHintWarn]}>
                {overCapacity
                  ? 'Over vehicle capacity — remove parcels or pick a bigger vehicle.'
                  : `One run from ${jobs.find(j => selectedBatch.includes(j.id))?.pickupPoint || 'the depot'} — pick them up together.`}
              </Text>
            </View>
            <TouchableOpacity style={[styles.batchBarBtn, overCapacity && styles.batchBarBtnDisabled]} onPress={acceptBatch} disabled={batchAccepting || overCapacity}>
              {batchAccepting ? <ActivityIndicator color="#fff" /> : <Text style={styles.batchBarBtnText}>Accept run</Text>}
            </TouchableOpacity>
          </View>
        </View>
      )}
    </SafeAreaView>
  );
};

// Filter Chip Component
const FilterChip = ({ label, active, count, icon, onPress }) => (
  <TouchableOpacity
    style={[
      styles.filterChip,
      active && styles.filterChipActive
    ]}
    onPress={onPress}
  >
    {icon && (
      <MaterialIcons 
        name={icon} 
        size={16} 
        color={active ? 'white' : '#0C2D48'} 
      />
    )}
    <Text style={[
      styles.filterChipText,
      active && styles.filterChipTextActive
    ]}>
      {label}
    </Text>
    {count !== undefined && (
      <View style={[
        styles.filterCount,
        active && styles.filterCountActive
      ]}>
        <Text style={[
          styles.filterCountText,
          active && styles.filterCountTextActive
        ]}>
          {count}
        </Text>
      </View>
    )}
  </TouchableOpacity>
);

// Job Card Component
const JobCard = ({ job, onAccept, onViewDetails, onViewMap, accessBlocker, batchSelectable, batchSelected, onToggleBatch }) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <View style={[styles.jobCard, batchSelected && styles.jobCardSelected]}>
      {/* Header */}
      <View style={styles.jobHeader}>
        <View style={styles.jobIdContainer}>
          <Text style={styles.jobId}>{job.bookingReference}</Text>
          {job.isCourier && (
            <View style={styles.courierBadge}>
              <MaterialIcons name="local-shipping" size={12} color="#1e40af" />
              <Text style={styles.courierBadgeText}>Courier</Text>
            </View>
          )}
          {job.recommended && (
            <View style={styles.recommendedBadge}>
              <MaterialIcons name="star" size={12} color="#92400e" />
              <Text style={styles.recommendedText}>Recommended</Text>
            </View>
          )}
        </View>
        <View style={styles.expiryBadge}>
          <MaterialIcons name="schedule" size={12} color="#dc2626" />
          <Text style={styles.expiryText}>{job.expiresIn}m left</Text>
        </View>
      </View>

      {batchSelectable && (
        <TouchableOpacity style={styles.batchSelectRow} onPress={onToggleBatch}>
          <MaterialIcons name={batchSelected ? 'check-box' : 'check-box-outline-blank'} size={22} color="#0C2D48" />
          <Text style={styles.batchSelectText}>
            Add to a multi-drop run{job.pickupPoint ? ` from ${job.pickupPoint}` : ''}{job.weight ? ` · ${job.weight}kg` : ''}
          </Text>
        </TouchableOpacity>
      )}

      {/* Route */}
      <View style={styles.jobRow}>
        <MaterialIcons name="location-on" size={20} color="#6b7280" />
        <View style={styles.routeInfo}>
          <Text style={styles.routeText}>
            {job.route.from} → {job.route.to}
          </Text>
          <Text style={styles.routeDetails}>
            {Number(job.distance || 0).toFixed(2)} km{job.duration ? ` • ${job.duration}` : ''}
          </Text>
        </View>
      </View>

      {/* Cargo */}
      <View style={styles.jobRow}>
        <MaterialIcons name="inventory" size={20} color="#6b7280" />
        <Text style={styles.cargoText}>{job.cargo}</Text>
      </View>

      {/* Earnings */}
      <View style={styles.earningsCard}>
        <View style={styles.earningsLeft}>
          <MaterialIcons name="attach-money" size={24} color="#16a34a" />
          <View>
            <Text style={styles.earningsLabel}>Your Earnings</Text>
            <Text style={styles.earningsAmount}>${job.earnings}</Text>
          </View>
        </View>
        <View style={styles.paymentBadge}>
          <Text style={styles.paymentLabel}>Payment</Text>
          <View style={[
            styles.paymentType,
            job.payment === 'digital' ? styles.paymentDigital : styles.paymentCash
          ]}>
            <Text style={styles.paymentTypeText}>
              {job.payment === 'digital' ? '✓ Digital' : 'Cash Pickup'}
            </Text>
          </View>
        </View>
      </View>

      {/* Shipper Info */}
      <View style={styles.shipperCard}>
        <View style={styles.shipperAvatar}>
          <Text style={styles.shipperInitial}>
            {job.shipper.name.charAt(0)}
          </Text>
        </View>
        <View style={styles.shipperInfo}>
          <Text style={styles.shipperName}>{job.shipper.name}</Text>
          <View style={styles.shipperRating}>
            <MaterialIcons name="star" size={14} color="#fbbf24" />
            <Text style={styles.ratingText}>{job.shipper.rating}</Text>
            <Text style={styles.tripsText}>• {job.shipper.trips} trips</Text>
          </View>
        </View>
      </View>

      {/* Pickup Time */}
      <View style={styles.jobRow}>
        <MaterialIcons name="schedule" size={20} color="#6b7280" />
        <View>
          <Text style={styles.pickupLabel}>Pickup</Text>
          <Text style={styles.pickupTime}>
            {job.pickup.date} • {job.pickup.time}
          </Text>
        </View>
      </View>

      {/* Return Loads */}
      {job.returnLoads > 0 && (
        <View style={styles.returnLoadsCard}>
          <MaterialIcons name="trending-up" size={16} color="#7c3aed" />
          <Text style={styles.returnLoadsText}>
            {job.returnLoads} return load{job.returnLoads > 1 ? 's' : ''} available
          </Text>
        </View>
      )}

      {/* Action Buttons */}
      <View style={styles.actionButtons}>
        <TouchableOpacity 
          style={styles.detailsButton}
          onPress={onViewDetails}
        >
          <Text style={styles.detailsButtonText}>View Details</Text>
        </TouchableOpacity>
        <TouchableOpacity 
          style={[styles.acceptButton, accessBlocker && styles.acceptButtonDisabled]}
          onPress={onAccept}
        >
          <Text style={styles.acceptButtonText}>{accessBlocker ? 'View Only' : 'Accept Job'}</Text>
          <MaterialIcons name={accessBlocker ? 'lock' : 'arrow-forward'} size={16} color="white" />
        </TouchableOpacity>
      </View>

      {/* Expanded Details */}
      {expanded && (
        <View style={styles.expandedDetails}>
          {job.cargoDetails?.value ? (
            <DetailRow label="Cargo Value" value={`$${Number(job.cargoDetails.value).toLocaleString()}${job.insurance?.required || job.insurance ? ' (Insured ✓)' : ''}`} />
          ) : null}
          {job.cargoDetails?.weight ? (
            <DetailRow label="Weight" value={`${job.cargoDetails.weight} kg`} />
          ) : null}
          {job.cargoDetails?.specialInstructions ? (
            <DetailRow label="Special Instructions" value={job.cargoDetails.specialInstructions} />
          ) : null}
          <DetailRow label="Payment Release" value="24 hours after delivery" />

          <TouchableOpacity style={styles.viewMapButton} onPress={onViewMap}>
            <Text style={styles.viewMapText}>📍 View Route Map</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
};

// Detail Row Component
const DetailRow = ({ label, value }) => (
  <View style={styles.detailRow}>
    <Text style={styles.detailLabel}>{label}</Text>
    <Text style={styles.detailValue}>{value}</Text>
  </View>
);

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#f9fafb',
  },
  scrollView: {
    flex: 1,
  },
  header: {
    backgroundColor: '#0C2D48',
    padding: 24,
    paddingTop: 40,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  refreshButton: {
    padding: 8,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loadingText: {
    marginTop: 12,
    fontSize: 16,
    color: '#6b7280',
  },
  headerTitle: {
    color: 'white',
    fontSize: 24,
    fontWeight: 'bold',
  },
  headerSubtitle: {
    color: 'white',
    fontSize: 14,
    opacity: 0.9,
    marginTop: 4,
  },
  section: {
    paddingHorizontal: 16,
    marginBottom: 16,
  },
  statsCard: {
    backgroundColor: 'white',
    borderRadius: 16,
    padding: 16,
    flexDirection: 'row',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 8,
    elevation: 4,
    marginTop: -10,
  },
  statItem: {
    flex: 1,
    alignItems: 'center',
  },
  statDivider: {
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: '#e5e7eb',
  },
  statNumber: {
    fontSize: 24,
    fontWeight: 'bold',
    marginBottom: 4,
  },
  statLabel: {
    fontSize: 12,
    color: '#6b7280',
  },
  blueText: {
    color: '#0C2D48',
  },
  greenText: {
    color: '#16a34a',
  },
  orangeText: {
    color: '#ea580c',
  },
  filtersContainer: {
    marginBottom: 8,
  },
  filtersContent: {
    gap: 8,
  },
  filterChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: 'white',
    borderWidth: 1,
    borderColor: '#d1d5db',
    marginRight: 8,
  },
  filterChipActive: {
    backgroundColor: '#0C2D48',
    borderColor: '#0C2D48',
  },
  filterChipText: {
    fontSize: 14,
    fontWeight: '500',
    color: '#374151',
    marginLeft: 4,
  },
  filterChipTextActive: {
    color: 'white',
  },
  filterCount: {
    backgroundColor: '#f3f4f6',
    borderRadius: 10,
    paddingHorizontal: 6,
    paddingVertical: 2,
    marginLeft: 4,
  },
  filterCountActive: {
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
  },
  filterCountText: {
    fontSize: 12,
    color: '#6b7280',
    fontWeight: '500',
  },
  filterCountTextActive: {
    color: 'white',
  },
  jobsList: {
    gap: 16,
  },
  accessNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: '#e0f2fe',
    borderWidth: 1,
    borderColor: '#bae6fd',
    borderRadius: 12,
    padding: 14,
    marginBottom: 16,
  },
  accessNoticeText: {
    flex: 1,
    color: '#0C2D48',
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
  },
  jobCard: {
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 4,
    elevation: 2,
    borderWidth: 1,
    borderColor: '#f3f4f6',
  },
  jobCardSelected: { borderColor: '#0C2D48', borderWidth: 2, backgroundColor: '#f8fafc' },
  courierBadge: { flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: '#dbeafe', borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3, marginLeft: 6 },
  courierBadgeText: { color: '#1e40af', fontSize: 10, fontWeight: '800' },
  batchSelectRow: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#eff6ff', borderRadius: 10, padding: 10, marginTop: 10 },
  batchSelectText: { flex: 1, color: '#1e3a5f', fontSize: 13, fontWeight: '600' },
  batchBar: { position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: '#0C2D48', paddingHorizontal: 16, paddingTop: 10, paddingBottom: 14 },
  batchVehicles: { marginBottom: 10 },
  vehChip: { borderWidth: 1, borderColor: 'rgba(255,255,255,0.4)', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  vehChipActive: { backgroundColor: '#fff', borderColor: '#fff' },
  vehChipText: { color: '#cbd5e1', fontWeight: '700', fontSize: 12 },
  vehChipTextActive: { color: '#0C2D48' },
  batchBarRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  batchBarTitle: { color: '#fff', fontWeight: '800', fontSize: 14 },
  batchBarHint: { color: '#cbd5e1', fontSize: 11, marginTop: 2 },
  batchBarHintWarn: { color: '#fca5a5' },
  batchBarBtn: { backgroundColor: '#F37021', borderRadius: 12, paddingHorizontal: 18, paddingVertical: 12, alignItems: 'center', justifyContent: 'center' },
  batchBarBtnDisabled: { opacity: 0.5 },
  batchBarBtnText: { color: '#fff', fontWeight: '800' },
  jobHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  jobIdContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  jobId: {
    fontSize: 12,
    fontFamily: 'monospace',
    color: '#6b7280',
  },
  recommendedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#fef3c7',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
    gap: 4,
  },
  recommendedText: {
    fontSize: 10,
    color: '#92400e',
    fontWeight: '500',
  },
  expiryBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  expiryText: {
    fontSize: 12,
    color: '#dc2626',
    fontWeight: '500',
  },
  jobRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    marginBottom: 12,
  },
  routeInfo: {
    flex: 1,
  },
  routeText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#1f2937',
    marginBottom: 2,
  },
  routeDetails: {
    fontSize: 14,
    color: '#6b7280',
  },
  cargoText: {
    fontSize: 14,
    color: '#374151',
    flex: 1,
  },
  earningsCard: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#f0fdf4',
    borderRadius: 8,
    padding: 12,
    marginBottom: 12,
  },
  earningsLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  earningsLabel: {
    fontSize: 12,
    color: '#6b7280',
  },
  earningsAmount: {
    fontSize: 24,
    fontWeight: 'bold',
    color: '#16a34a',
  },
  paymentBadge: {
    alignItems: 'flex-end',
  },
  paymentLabel: {
    fontSize: 12,
    color: '#6b7280',
    marginBottom: 4,
  },
  paymentType: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
  },
  paymentDigital: {
    backgroundColor: '#dbeafe',
  },
  paymentCash: {
    backgroundColor: '#fed7aa',
  },
  paymentTypeText: {
    fontSize: 12,
    fontWeight: '500',
  },
  shipperCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#f8fafc',
    borderRadius: 8,
    padding: 12,
    marginBottom: 12,
    gap: 12,
  },
  shipperAvatar: {
    width: 40,
    height: 40,
    backgroundColor: '#0C2D48',
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
  },
  shipperInitial: {
    color: 'white',
    fontSize: 16,
    fontWeight: 'bold',
  },
  shipperInfo: {
    flex: 1,
  },
  shipperName: {
    fontSize: 14,
    fontWeight: '500',
    color: '#1f2937',
    marginBottom: 2,
  },
  shipperRating: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  ratingText: {
    fontSize: 12,
    color: '#374151',
    fontWeight: '500',
  },
  tripsText: {
    fontSize: 12,
    color: '#6b7280',
  },
  pickupLabel: {
    fontSize: 12,
    color: '#6b7280',
  },
  pickupTime: {
    fontSize: 14,
    fontWeight: '500',
    color: '#1f2937',
  },
  returnLoadsCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#f3e8ff',
    borderRadius: 6,
    padding: 8,
    marginBottom: 12,
    gap: 8,
  },
  returnLoadsText: {
    fontSize: 14,
    color: '#7c3aed',
    fontWeight: '500',
  },
  actionButtons: {
    flexDirection: 'row',
    gap: 12,
  },
  detailsButton: {
    flex: 1,
    paddingVertical: 12,
    borderWidth: 2,
    borderColor: '#0C2D48',
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailsButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#0C2D48',
  },
  acceptButton: {
    flex: 1,
    paddingVertical: 12,
    backgroundColor: '#0C2D48',
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 8,
  },
  acceptButtonDisabled: {
    backgroundColor: '#94a3b8',
  },
  acceptButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: 'white',
  },
  expandedDetails: {
    marginTop: 16,
    paddingTop: 16,
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
    gap: 12,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  detailLabel: {
    fontSize: 14,
    color: '#6b7280',
  },
  detailValue: {
    fontSize: 14,
    fontWeight: '500',
    color: '#1f2937',
  },
  viewMapButton: {
    alignSelf: 'flex-start',
  },
  viewMapText: {
    color: '#0C2D48',
    fontSize: 14,
    fontWeight: '500',
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: 48,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#374151',
    marginTop: 16,
  },
  emptySubtitle: {
    fontSize: 14,
    color: '#6b7280',
    marginTop: 4,
    textAlign: 'center',
  },
  clearFiltersButton: {
    marginTop: 16,
  },
  clearFiltersText: {
    color: '#0C2D48',
    fontSize: 16,
    fontWeight: '600',
  },
  bottomPadding: {
    height: 20, // Reduced from 80 since no bottom nav
  },
});

export default AvailableJobsScreen;

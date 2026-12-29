import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  StatusBar,
  Alert,
  Dimensions,
  ActivityIndicator,
  Image,
  Platform
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import * as ImagePicker from 'expo-image-picker';
import apiService from '../../services/apiService';

// ============ Pre-trip vehicle safety checklist (shared with AcceptJobConfirmation) ============
// Items come from the server template; answers are { [key]: true | false | 'na' }.

export const usePreTripChecklistTemplate = () => {
  const [template, setTemplate] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      const response = await apiService.getPreTripChecklistTemplate();
      setTemplate(response.data || null);
    } catch (loadError) {
      setError(loadError.message || 'Could not load the safety checklist');
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  return { template, error, reload: load };
};

export const getChecklistSummary = (items = [], answers = {}) => {
  const unanswered = items.filter(item => answers[item.key] === undefined);
  const criticalFailures = items.filter(item => item.critical && answers[item.key] === false);
  return { unanswered, criticalFailures, complete: items.length > 0 && unanswered.length === 0 };
};

export const buildChecklistPayload = (items = [], answers = {}) => items.map(item => (
  answers[item.key] === 'na'
    ? { key: item.key, notApplicable: true }
    : { key: item.key, passed: answers[item.key] === true }
));

export const PreTripSafetyChecklist = ({ items = [], answers = {}, onChange }) => {
  const sections = items.reduce((groups, item) => {
    (groups[item.section] = groups[item.section] || []).push(item);
    return groups;
  }, {});
  const setAnswer = (key, value) => onChange({ ...answers, [key]: value });

  return (
    <View>
      {Object.entries(sections).map(([section, sectionItems]) => (
        <View key={section} style={safetyStyles.section}>
          <Text style={safetyStyles.sectionTitle}>{section}</Text>
          {sectionItems.map(item => (
            <View key={item.key} style={safetyStyles.row}>
              <View style={safetyStyles.labelWrap}>
                <Text style={safetyStyles.label}>{item.label}</Text>
                {item.critical && <Text style={safetyStyles.critical}>Critical — a fail blocks the trip</Text>}
              </View>
              <AnswerButton label="OK" tone="pass" active={answers[item.key] === true} onPress={() => setAnswer(item.key, true)} />
              <AnswerButton label="Fail" tone="fail" active={answers[item.key] === false} onPress={() => setAnswer(item.key, false)} />
              {item.optional && (
                <AnswerButton label="N/A" tone="na" active={answers[item.key] === 'na'} onPress={() => setAnswer(item.key, 'na')} />
              )}
            </View>
          ))}
        </View>
      ))}
    </View>
  );
};

const AnswerButton = ({ label, tone, active, onPress }) => (
  <TouchableOpacity
    style={[safetyStyles.answer, active && safetyStyles[`answer_${tone}`]]}
    onPress={onPress}
  >
    <Text style={[safetyStyles.answerText, active && safetyStyles.answerTextActive]}>{label}</Text>
  </TouchableOpacity>
);

const PickupChecklistScreen = ({ navigation, route }) => {
  const { job, shipmentId } = route.params || {};
  const [checklist, setChecklist] = useState({
    arrived: false,
    inspected: false,
    photos: [],
    signature: null
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isUploadingEvidence, setIsUploadingEvidence] = useState(false);

  const jobData = job || {};
  const pickupShipmentId = shipmentId || jobData.shipmentId || jobData._id;

  // Pickup is blocked server-side until a recent pre-trip checklist with no failed
  // critical item exists for this shipment.
  const { template: safetyTemplate, error: safetyTemplateError, reload: reloadSafetyTemplate } = usePreTripChecklistTemplate();
  const [safetyAnswers, setSafetyAnswers] = useState({});
  const [safetyStatus, setSafetyStatus] = useState(null);
  const [safetySubmitting, setSafetySubmitting] = useState(false);
  const safetyItems = safetyTemplate?.items || [];
  const safetySummary = getChecklistSummary(safetyItems, safetyAnswers);
  const safetyReady = Boolean(safetyStatus?.ready);

  const loadSafetyStatus = useCallback(async () => {
    if (!pickupShipmentId) return;
    try {
      const response = await apiService.getPreTripChecklistStatus(pickupShipmentId);
      setSafetyStatus(response.data || null);
    } catch (error) {
      setSafetyStatus({ ready: false, issues: [error.message || 'Could not check the pre-trip checklist'] });
    }
  }, [pickupShipmentId]);

  useEffect(() => { loadSafetyStatus(); }, [loadSafetyStatus]);

  const submitSafetyChecklist = async () => {
    if (!safetySummary.complete) {
      Alert.alert('Checklist incomplete', `Answer every item (${safetySummary.unanswered.length} left).`);
      return;
    }
    setSafetySubmitting(true);
    try {
      const response = await apiService.submitPreTripChecklist({
        shipmentId: pickupShipmentId,
        checklist: buildChecklistPayload(safetyItems, safetyAnswers)
      });
      if (response.data?.preTrip?.passed === false) {
        Alert.alert('Trip blocked', response.message || 'Fix the failed critical items and submit the checklist again.');
      }
      await loadSafetyStatus();
    } catch (error) {
      Alert.alert('Checklist not saved', error.message || 'Could not submit the safety checklist.');
    } finally {
      setSafetySubmitting(false);
    }
  };
  const cargoDetails = jobData.cargoDetails || {};
  const cargoLabel = cargoDetails.description ||
    `${cargoDetails.weight || jobData.weight || 0} kg ${cargoDetails.type || jobData.cargoType || 'cargo'}`;
  const quantityLabel = cargoDetails.quantity
    ? `Count: ${cargoDetails.quantity}`
    : 'Count: verify against booking details';
  const conditionLabel = cargoDetails.condition || cargoDetails.handlingInstructions
    ? `Condition: ${cargoDetails.condition || cargoDetails.handlingInstructions}`
    : 'Condition: record visible damage before loading';

  const handleCompletePickup = async () => {
    if (!checklist.signature) return;

    // Use shipmentId from params or jobData
    const currentShipmentId = shipmentId || jobData.shipmentId || jobData._id;

    if (!currentShipmentId) {
      Alert.alert('Error', 'Shipment ID not found. Please try again.');
      return;
    }

    setIsSubmitting(true);

    try {
      // Call the confirm-pickup API endpoint
      const response = await apiService.post(`/transporter/shipments/${currentShipmentId}/confirm-pickup`, {
        photos: checklist.photos.map(photo => photo.path),
        notes: `Goods inspected and match description. ${checklist.photos.length} photos taken.`,
        signature: checklist.signature.path
      });

      if (response.success) {
        Alert.alert(
          'Pickup Confirmed',
          'Cargo has been picked up successfully. Starting journey.',
          [
            {
              text: 'OK',
              onPress: () => navigation.navigate('ActiveDeliveries', {
                job: jobData,
                bookingId: jobData.bookingReference || jobData.id,
                shipmentId: currentShipmentId
              })
            }
          ]
        );
      } else {
        Alert.alert('Error', response.message || 'Failed to confirm pickup');
      }
    } catch (error) {
      console.error('Confirm pickup error:', error);
      Alert.alert('Error', error.message || 'Failed to confirm pickup. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const requestCameraPermission = async () => {
    if (Platform.OS === 'web') return true;

    const { status } = await ImagePicker.requestCameraPermissionsAsync();
    if (status !== 'granted') {
      Alert.alert('Permission required', 'Camera access is required to capture shipment evidence.');
      return false;
    }
    return true;
  };

  const captureImage = async ({ aspect = [4, 3] } = {}) => {
    const hasPermission = await requestCameraPermission();
    if (!hasPermission) return null;

    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsEditing: true,
      aspect,
      quality: 0.8
    });

    return result.canceled ? null : result.assets?.[0]?.uri;
  };

  const takePhoto = async () => {
    if (!checklist.inspected || checklist.photos.length >= 4 || isUploadingEvidence) return;

    setIsUploadingEvidence(true);
    try {
      const uri = await captureImage();
      if (!uri) return;

      const response = await apiService.uploadPODPhoto(uri, shipmentId || jobData.shipmentId || jobData._id);
      const path = response.data?.path || response.data?.url;
      if (!path) throw new Error('Photo upload did not return a file path');

      setChecklist(current => ({
        ...current,
        photos: [...current.photos, { uri, path }]
      }));
    } catch (error) {
      console.error('Pickup photo upload error:', error);
      Alert.alert('Upload failed', error.message || 'Failed to upload pickup photo.');
    } finally {
      setIsUploadingEvidence(false);
    }
  };

  const captureSignature = async () => {
    if (checklist.photos.length < 3 || checklist.signature || isUploadingEvidence) return;

    setIsUploadingEvidence(true);
    try {
      const uri = await captureImage({ aspect: [16, 9] });
      if (!uri) return;

      const response = await apiService.uploadSignature(uri, shipmentId || jobData.shipmentId || jobData._id);
      const path = response.data?.path || response.data?.url;
      if (!path) throw new Error('Signature upload did not return a file path');

      setChecklist(current => ({
        ...current,
        signature: { uri, path }
      }));
    } catch (error) {
      console.error('Pickup signature upload error:', error);
      Alert.alert('Upload failed', error.message || 'Failed to upload signature image.');
    } finally {
      setIsUploadingEvidence(false);
    }
  };

  return (
    <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      
      {/* Header */}
      <View style={styles.header}>
        <View style={styles.headerTop}>
          <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()}>
            <MaterialIcons name="arrow-back" size={24} color="white" />
          </TouchableOpacity>
          <View style={styles.headerText}>
            <Text style={styles.headerTitle}>Pickup Checklist</Text>
            <Text style={styles.jobId}>{jobData.bookingReference || jobData._id?.slice(-8)?.toUpperCase() || 'Job'}</Text>
          </View>
        </View>
      </View>

      <ScrollView style={styles.scrollView} showsVerticalScrollIndicator={false}>
        {/* Step 0: Pre-trip vehicle safety check */}
        <View style={styles.section}>
          <ChecklistCard
            number="0"
            title="Vehicle Safety Check"
            completed={safetyReady}
          >
            {safetyReady ? (
              <View style={styles.completedStatus}>
                <MaterialIcons name="check-circle" size={16} color="#16a34a" />
                <Text style={styles.completedText}>
                  Pre-trip checklist passed
                  {safetyStatus?.latest?.createdAt
                    ? ` at ${new Date(safetyStatus.latest.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : ''}
                </Text>
              </View>
            ) : (
              <>
                {(safetyStatus?.issues || []).map(issue => (
                  <Text key={issue} style={safetyStyles.issue}>{issue}</Text>
                ))}
                {safetyTemplateError ? (
                  <TouchableOpacity onPress={reloadSafetyTemplate}>
                    <Text style={safetyStyles.issue}>{safetyTemplateError} — tap to retry</Text>
                  </TouchableOpacity>
                ) : !safetyTemplate ? (
                  <ActivityIndicator color="#0C2D48" />
                ) : (
                  <PreTripSafetyChecklist items={safetyItems} answers={safetyAnswers} onChange={setSafetyAnswers} />
                )}
                <TouchableOpacity
                  style={[styles.actionButton, (!safetySummary.complete || safetySubmitting) && styles.actionButtonDisabled]}
                  onPress={submitSafetyChecklist}
                  disabled={!safetySummary.complete || safetySubmitting}
                >
                  {safetySubmitting ? (
                    <ActivityIndicator color="white" size="small" />
                  ) : (
                    <>
                      <MaterialIcons name="playlist-add-check" size={20} color="white" />
                      <Text style={styles.actionButtonText}>Submit Safety Check</Text>
                    </>
                  )}
                </TouchableOpacity>
              </>
            )}
          </ChecklistCard>
        </View>

        {/* Step 1: Check In */}
        <View style={styles.section}>
          <ChecklistCard
            number="1"
            title="Check In"
            completed={checklist.arrived}
            locked={!safetyReady}
          >
            <TouchableOpacity
              style={[styles.actionButton, checklist.arrived && styles.actionButtonCompleted, !safetyReady && styles.actionButtonDisabled]}
              onPress={() => setChecklist({...checklist, arrived: true, arrivedAt: new Date().toISOString()})}
              disabled={checklist.arrived || !safetyReady}
            >
              <MaterialIcons name="location-on" size={20} color="white" />
              <Text style={styles.actionButtonText}>I've Arrived at Pickup Location</Text>
            </TouchableOpacity>
            {checklist.arrived && (
              <View style={styles.completedStatus}>
                <MaterialIcons name="check-circle" size={16} color="#16a34a" />
                <Text style={styles.completedText}>
                  Checked in at {new Date(checklist.arrivedAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  {jobData.route?.pickup?.address ? ` • ${jobData.route.pickup.address}` : ''}
                </Text>
              </View>
            )}
          </ChecklistCard>
        </View>

        {/* Step 2: Inspect Goods */}
        <View style={styles.section}>
          <ChecklistCard
            number="2"
            title="Inspect Goods"
            completed={checklist.inspected}
            locked={!checklist.arrived}
          >
            <View style={styles.inspectionList}>
              <InspectionItem label={`Match description: ${cargoLabel}`} />
              <InspectionItem label={quantityLabel} />
              <InspectionItem label={conditionLabel} />
            </View>
            <TouchableOpacity
              style={[styles.actionButton, checklist.inspected && styles.actionButtonCompleted, !checklist.arrived && styles.actionButtonDisabled]}
              onPress={() => setChecklist({...checklist, inspected: true})}
              disabled={!checklist.arrived || checklist.inspected}
            >
              <MaterialIcons name="check-circle" size={20} color="white" />
              <Text style={styles.actionButtonText}>Goods Match Description</Text>
            </TouchableOpacity>
          </ChecklistCard>
        </View>

        {/* Step 3: Take Photos */}
        <View style={styles.section}>
          <ChecklistCard
            number="3"
            title="Take Photos"
            completed={checklist.photos.length >= 3}
            locked={!checklist.inspected}
          >
            <Text style={styles.photoInstruction}>Minimum 3 photos required</Text>
            <View style={styles.photosGrid}>
              {[1, 2, 3, 4].map((n) => (
                <TouchableOpacity
                  key={n}
                  style={[styles.photoButton, checklist.photos[n-1] && styles.photoButtonCompleted]}
                  onPress={takePhoto}
                  disabled={!checklist.inspected || checklist.photos[n-1] || isUploadingEvidence}
                >
                  {checklist.photos[n-1] ? (
                    <>
                      <Image source={{ uri: checklist.photos[n-1].uri }} style={styles.photoPreview} />
                      <View style={styles.photoBadge}>
                        <MaterialIcons name="check-circle" size={16} color="#16a34a" />
                      </View>
                    </>
                  ) : (
                    <>
                      <MaterialIcons name="camera-alt" size={24} color="#9ca3af" />
                      <Text style={styles.photoButtonText}>Take Photo</Text>
                    </>
                  )}
                </TouchableOpacity>
              ))}
            </View>
          </ChecklistCard>
        </View>

        {/* Step 4: Get Signature */}
        <View style={styles.section}>
          <ChecklistCard
            number="4"
            title="Shipper Signature"
            completed={checklist.signature}
            locked={checklist.photos.length < 3}
          >
            <TouchableOpacity
              style={[styles.actionButton, styles.signatureButton, checklist.signature && styles.actionButtonCompleted, checklist.photos.length < 3 && styles.actionButtonDisabled]}
              onPress={captureSignature}
              disabled={checklist.photos.length < 3 || checklist.signature || isUploadingEvidence}
            >
              <MaterialIcons name="edit" size={20} color="white" />
              <Text style={styles.actionButtonText}>Get Shipper Signature</Text>
            </TouchableOpacity>
            {checklist.signature && (
              <View style={styles.completedStatus}>
                <MaterialIcons name="check-circle" size={16} color="#16a34a" />
                <Text style={styles.completedText}>Signature image captured</Text>
              </View>
            )}
          </ChecklistCard>
        </View>

        {/* Complete Pickup Button */}
        <View style={styles.section}>
          <TouchableOpacity
            style={[styles.completeButton, (!checklist.signature || isSubmitting) && styles.completeButtonDisabled]}
            onPress={handleCompletePickup}
            disabled={!checklist.signature || isSubmitting}
          >
            {isSubmitting ? (
              <ActivityIndicator color="white" size="small" />
            ) : (
              <Text style={styles.completeButtonText}>Complete Pickup & Start Journey</Text>
            )}
          </TouchableOpacity>
        </View>

        {/* Bottom Padding */}
        <View style={styles.bottomPadding} />
      </ScrollView>
    </SafeAreaView>
  );
};

// Checklist Card Component
const ChecklistCard = ({ number, title, completed, locked, children }) => (
  <View style={[styles.checklistCard, completed && styles.checklistCardCompleted, locked && styles.checklistCardLocked]}>
    <View style={styles.checklistHeader}>
      <View style={[styles.stepNumber, completed && styles.stepNumberCompleted]}>
        <Text style={[styles.stepNumberText, completed && styles.stepNumberTextCompleted]}>
          {completed ? '✓' : number}
        </Text>
      </View>
      <Text style={styles.checklistTitle}>{title}</Text>
      {locked && (
        <View style={styles.lockedBadge}>
          <MaterialIcons name="lock" size={12} color="#6b7280" />
          <Text style={styles.lockedText}>Complete previous steps</Text>
        </View>
      )}
    </View>
    {children}
  </View>
);

// Inspection Item Component
const InspectionItem = ({ label }) => (
  <View style={styles.inspectionItem}>
    <MaterialIcons name="check" size={16} color="#9ca3af" />
    <Text style={styles.inspectionLabel}>{label}</Text>
  </View>
);

const safetyStyles = StyleSheet.create({
  section: { marginBottom: 12 },
  sectionTitle: { fontSize: 13, fontWeight: '700', color: '#0C2D48', textTransform: 'uppercase', marginBottom: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#f3f4f6' },
  labelWrap: { flex: 1 },
  label: { fontSize: 14, color: '#111827' },
  critical: { fontSize: 11, color: '#b45309', marginTop: 2 },
  answer: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: '#d1d5db' },
  answer_pass: { backgroundColor: '#16a34a', borderColor: '#16a34a' },
  answer_fail: { backgroundColor: '#dc2626', borderColor: '#dc2626' },
  answer_na: { backgroundColor: '#6b7280', borderColor: '#6b7280' },
  answerText: { fontSize: 12, fontWeight: '600', color: '#374151' },
  answerTextActive: { color: 'white' },
  issue: { fontSize: 13, color: '#b91c1c', marginBottom: 8 },
});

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
  },
  headerTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  backButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerText: {
    flex: 1,
  },
  headerTitle: {
    color: 'white',
    fontSize: 24,
    fontWeight: 'bold',
  },
  jobId: {
    color: 'white',
    fontSize: 14,
    opacity: 0.9,
    fontFamily: 'monospace',
    marginTop: 4,
  },
  section: {
    paddingHorizontal: 16,
    marginBottom: 16,
  },
  checklistCard: {
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 16,
    borderWidth: 2,
    borderColor: '#e5e7eb',
  },
  checklistCardCompleted: {
    borderColor: '#16a34a',
  },
  checklistCardLocked: {
    opacity: 0.5,
  },
  checklistHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
    gap: 12,
  },
  stepNumber: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#e5e7eb',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepNumberCompleted: {
    backgroundColor: '#16a34a',
  },
  stepNumberText: {
    fontSize: 14,
    fontWeight: 'bold',
    color: '#6b7280',
  },
  stepNumberTextCompleted: {
    color: 'white',
  },
  checklistTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#1f2937',
    flex: 1,
  },
  lockedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  lockedText: {
    fontSize: 12,
    color: '#6b7280',
  },
  actionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#0C2D48',
    paddingVertical: 12,
    borderRadius: 8,
    gap: 8,
  },
  actionButtonCompleted: {
    backgroundColor: '#16a34a',
  },
  actionButtonDisabled: {
    backgroundColor: '#9ca3af',
  },
  actionButtonText: {
    color: 'white',
    fontSize: 16,
    fontWeight: '600',
  },
  signatureButton: {
    backgroundColor: '#7c3aed',
  },
  completedStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#f0fdf4',
    padding: 8,
    borderRadius: 6,
    marginTop: 8,
    gap: 6,
  },
  completedText: {
    fontSize: 12,
    color: '#166534',
  },
  inspectionList: {
    gap: 8,
    marginBottom: 12,
  },
  inspectionItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  inspectionLabel: {
    fontSize: 14,
    color: '#6b7280',
  },
  photoInstruction: {
    fontSize: 14,
    color: '#6b7280',
    marginBottom: 12,
  },
  photosGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  photoButton: {
  width: (Dimensions.get('window').width - 64) / 4,
  aspectRatio: 1,
  borderWidth: 2,
  borderColor: '#e5e7eb',
  borderStyle: 'dashed',
  borderRadius: 8,
  alignItems: 'center',
  justifyContent: 'center',
},
  photoButtonCompleted: {
    borderColor: '#16a34a',
    borderStyle: 'solid',
    backgroundColor: '#f0fdf4',
  },
  photoPreview: {
    width: '100%',
    height: '100%',
    borderRadius: 6,
  },
  photoBadge: {
    position: 'absolute',
    right: 4,
    bottom: 4,
    borderRadius: 12,
    backgroundColor: 'white',
    padding: 2,
  },
  photoButtonText: {
    fontSize: 12,
    color: '#9ca3af',
    marginTop: 4,
  },
  photoButtonTextCompleted: {
    fontSize: 12,
    color: '#16a34a',
    marginTop: 4,
    fontWeight: '500',
  },
  completeButton: {
    backgroundColor: '#0C2D48',
    paddingVertical: 16,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  completeButtonDisabled: {
    backgroundColor: '#9ca3af',
  },
  completeButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: 'white',
  },
  bottomPadding: {
    height: 20,
  },
});

export default PickupChecklistScreen;

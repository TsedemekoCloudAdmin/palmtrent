// In-app safety incident form (Safety & Compliance 11.1 / 11.5): type, severity, guided questions,
// photos, auto-captured GPS, optional trip link and anonymous reporting. Emergencies go to SOS.
import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  TextInput,
  ScrollView,
  StyleSheet,
  StatusBar,
  Alert,
  ActivityIndicator,
  Image,
  Switch,
  Platform
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import * as ImagePicker from 'expo-image-picker';
import * as Location from 'expo-location';
import apiService from '../../services/apiService';
import SOSButton from '../components/SOSButton';

const MAX_PHOTOS = 6;

// The police case number from the guided police question, for the claim form.
// Answers like "No" carry no number and are ignored.
const policeCaseNumberFrom = (questions = [], answers = {}) => {
  const index = questions.findIndex(question => /police/i.test(question));
  const answer = index >= 0 ? String(answers[index] || '').trim() : '';
  if (!/\d/.test(answer)) return '';
  return answer.replace(/^(yes|yeah|reported)[\s,.:;-]*/i, '').slice(0, 100);
};

// Used until /safety/incidents/types answers (same keys as the backend list)
const FALLBACK_TYPES = [
  { key: 'accident', label: 'Accident (minor or major)', defaultSeverity: 'high', emergency: true, questions: [] },
  { key: 'breakdown', label: 'Vehicle breakdown', defaultSeverity: 'medium', questions: [] },
  { key: 'theft_hijacking', label: 'Theft / hijacking (or attempt)', defaultSeverity: 'critical', emergency: true, questions: [] },
  { key: 'police_stop', label: 'Police stop', defaultSeverity: 'low', questions: [] },
  { key: 'cargo_damage', label: 'Cargo damage', defaultSeverity: 'medium', questions: [] },
  { key: 'health_emergency', label: 'Health emergency', defaultSeverity: 'critical', emergency: true, questions: [] },
  { key: 'unsafe_driving', label: 'Unsafe or reckless driving / speeding', defaultSeverity: 'high', questions: [] },
  { key: 'fatigue', label: 'Driver fatigue', defaultSeverity: 'medium', questions: [] },
  { key: 'harassment', label: 'Harassment, threats or discrimination', defaultSeverity: 'high', questions: [] },
  { key: 'other', label: 'Other', defaultSeverity: 'medium', questions: [] }
];

const TYPE_ICONS = {
  accident: { icon: 'directions-car', color: '#ef4444' },
  breakdown: { icon: 'build', color: '#f59e0b' },
  theft_hijacking: { icon: 'security', color: '#b91c1c' },
  police_stop: { icon: 'policy', color: '#3b82f6' },
  cargo_damage: { icon: 'inventory', color: '#ec4899' },
  health_emergency: { icon: 'local-hospital', color: '#dc2626' },
  unsafe_driving: { icon: 'warning', color: '#f97316' },
  fatigue: { icon: 'hotel', color: '#8b5cf6' },
  harassment: { icon: 'report', color: '#7c3aed' },
  other: { icon: 'help-outline', color: '#6b7280' }
};

const SEVERITIES = [
  { key: 'low', label: 'Low', color: '#16a34a' },
  { key: 'medium', label: 'Medium', color: '#f59e0b' },
  { key: 'high', label: 'High', color: '#f97316' },
  { key: 'critical', label: 'Critical', color: '#dc2626' }
];

const ReportIncidentScreen = ({ navigation, route }) => {
  const { shipmentId, bookingId, bookingReference, incidentType: initialType } = route.params || {};
  const [types, setTypes] = useState(FALLBACK_TYPES);
  const [sosGuidance, setSosGuidance] = useState('If anyone is in danger or injured, use the SOS button now. This form is for reporting, not emergency dispatch.');
  const [selectedType, setSelectedType] = useState(initialType || null);
  const [severity, setSeverity] = useState(null);
  const [description, setDescription] = useState('');
  const [answers, setAnswers] = useState({});
  const [photos, setPhotos] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [location, setLocation] = useState(null);
  const [locating, setLocating] = useState(false);
  const [anonymous, setAnonymous] = useState(false);
  const [linkTrip, setLinkTrip] = useState(Boolean(shipmentId || bookingId));
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState(null);

  const typeInfo = useMemo(() => types.find(item => item.key === selectedType), [types, selectedType]);
  const occurredAt = useMemo(() => new Date(), []);

  useEffect(() => {
    let mounted = true;
    apiService.getIncidentTypes()
      .then((response) => {
        if (!mounted || !response?.data?.types?.length) return;
        setTypes(response.data.types);
        if (response.data.sosGuidance) setSosGuidance(response.data.sosGuidance);
      })
      .catch(() => {});
    captureLocation();
    return () => {
      mounted = false;
    };
  }, []);

  const captureLocation = async () => {
    setLocating(true);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setLocation(null);
        return;
      }
      const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      const next = { latitude: position.coords.latitude, longitude: position.coords.longitude };
      try {
        const [place] = await Location.reverseGeocodeAsync(next);
        if (place) {
          next.address = [place.name, place.street, place.city || place.subregion, place.region].filter(Boolean).join(', ');
        }
      } catch (geocodeError) {
        // Coordinates alone are enough
      }
      setLocation(next);
    } catch (error) {
      console.error('Incident location error:', error);
    } finally {
      setLocating(false);
    }
  };

  const chooseType = (type) => {
    setSelectedType(type.key);
    if (!severity) setSeverity(type.defaultSeverity || 'medium');
    if (type.emergency) {
      Alert.alert('Is anyone in danger?', sosGuidance, [{ text: 'Continue report', style: 'cancel' }]);
    }
  };

  const addPhoto = async (fromCamera) => {
    if (photos.length >= MAX_PHOTOS) {
      Alert.alert('Photos', `You can attach up to ${MAX_PHOTOS} photos.`);
      return;
    }
    try {
      if (Platform.OS !== 'web') {
        const permission = fromCamera
          ? await ImagePicker.requestCameraPermissionsAsync()
          : await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (permission.status !== 'granted') {
          Alert.alert('Permission needed', fromCamera ? 'Camera access is needed to take a photo.' : 'Photo library access is needed to attach a photo.');
          return;
        }
      }
      const options = { mediaTypes: ImagePicker.MediaTypeOptions.Images, quality: 0.7 };
      const picked = fromCamera ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
      if (picked.canceled || !picked.assets?.[0]) return;

      const asset = picked.assets[0];
      setUploading(true);
      const url = await apiService.uploadIncidentPhoto(asset);
      setPhotos(current => [...current, { uri: asset.uri, url }]);
    } catch (error) {
      Alert.alert('Upload failed', error.message || 'Could not attach the photo. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  const removePhoto = (url) => setPhotos(current => current.filter(photo => photo.url !== url));

  const handleSubmit = async () => {
    if (!selectedType) {
      Alert.alert('Incident type', 'Please choose what happened.');
      return;
    }
    if (!description.trim()) {
      Alert.alert('Description', 'Please describe what happened.');
      return;
    }

    setSubmitting(true);
    try {
      const questions = typeInfo?.questions || [];
      const response = await apiService.reportIncident({
        incidentType: selectedType,
        severity: severity || typeInfo?.defaultSeverity,
        description: description.trim(),
        occurredAt: occurredAt.toISOString(),
        guidedAnswers: questions
          .map((question, index) => ({ question, answer: (answers[index] || '').trim() }))
          .filter(item => item.answer),
        attachments: photos.map(photo => photo.url),
        location: location || undefined,
        anonymous,
        shipmentId: linkTrip ? shipmentId : undefined,
        bookingId: linkTrip && !shipmentId ? bookingId : undefined
      });
      if (response?.success) {
        setResult(response);
      } else {
        Alert.alert('Not sent', response?.message || 'The report could not be sent.');
      }
    } catch (error) {
      Alert.alert('Not sent', error.message || 'The report could not be sent. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  // Insured bookings go to the insurance claim form with this report filled in;
  // uninsured ones can only raise a platform dispute.
  const openClaim = (claim) => {
    const claimBookingId = claim.booking || bookingId;
    if (!claim.eligible) {
      navigation.navigate('Dispute', { bookingId: claimBookingId });
      return;
    }
    navigation.navigate('FileInsuranceClaim', {
      bookingId: claimBookingId,
      prefill: {
        incidentType: selectedType,
        description: description.trim(),
        occurredAt: occurredAt.toISOString(),
        location: location?.address || '',
        coordinates: location ? { latitude: location.latitude, longitude: location.longitude } : undefined,
        policeReportNumber: policeCaseNumberFrom(typeInfo?.questions, answers),
        photos: photos.map(photo => ({ uri: photo.uri })),
        safetyReportId: result?.data?._id
      }
    });
  };

  if (result) {
    const claim = result.claimGuidance;
    return (
      <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
        <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
        <View style={styles.header}>
          <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()}>
            <MaterialIcons name="close" size={24} color="white" />
          </TouchableOpacity>
          <Text style={styles.headerTitle}>Report sent</Text>
        </View>
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.confirmCard}>
            <MaterialIcons name="check-circle" size={56} color="#16a34a" />
            <Text style={styles.confirmTitle}>Thank you for reporting</Text>
            <Text style={styles.confirmText}>{result.message}</Text>
            {result.supportTicket?.ticketReference && (
              <View style={styles.referenceCard}>
                <Text style={styles.referenceLabel}>Support case</Text>
                <Text style={styles.referenceValue}>{result.supportTicket.ticketReference}</Text>
              </View>
            )}
            {result.data?.anonymous && (
              <Text style={styles.confirmHint}>Your name is hidden from the other parties on this trip. Only the Palmtrent safety team can see who reported it.</Text>
            )}
          </View>

          {result.sosGuidance && (
            <View style={styles.emergencyBanner}>
              <MaterialIcons name="warning" size={22} color="#b91c1c" />
              <Text style={styles.emergencyText}>{result.sosGuidance}</Text>
            </View>
          )}

          {claim?.message && (
            <View style={[styles.infoCard, !claim.eligible && styles.infoCardMuted]}>
              <MaterialIcons name="shield" size={22} color={claim.eligible ? '#1e40af' : '#6b7280'} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.infoText, !claim.eligible && styles.infoTextMuted]}>{claim.message}</Text>
                {(claim.booking || bookingId) && (
                  <TouchableOpacity
                    style={styles.linkButton}
                    onPress={() => openClaim(claim)}
                  >
                    <Text style={[styles.linkButtonText, !claim.eligible && styles.infoTextMuted]}>
                      {claim.eligible ? 'File an insurance claim' : 'Raise a dispute instead'}
                    </Text>
                    <MaterialIcons name="chevron-right" size={18} color={claim.eligible ? '#1e40af' : '#6b7280'} />
                  </TouchableOpacity>
                )}
              </View>
            </View>
          )}

          <TouchableOpacity style={styles.submitButton} onPress={() => navigation.replace('MySafetyReports')}>
            <MaterialIcons name="list-alt" size={20} color="white" />
            <Text style={styles.submitButtonText}>View my safety reports</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondaryButton} onPress={() => navigation.goBack()}>
            <Text style={styles.secondaryButtonText}>Done</Text>
          </TouchableOpacity>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      <View style={styles.header}>
        <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()}>
          <MaterialIcons name="arrow-back" size={24} color="white" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Report a safety incident</Text>
        <TouchableOpacity style={styles.headerAction} onPress={() => navigation.navigate('MySafetyReports')}>
          <MaterialIcons name="list-alt" size={22} color="white" />
        </TouchableOpacity>
      </View>

      <ScrollView style={styles.scrollView} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/* Emergencies use SOS, not this form */}
        <View style={styles.emergencyBanner}>
          <MaterialIcons name="warning" size={22} color="#b91c1c" />
          <Text style={styles.emergencyText}>{sosGuidance}</Text>
          <SOSButton shipmentId={shipmentId} bookingId={bookingId} size="small" showLabel={false} />
        </View>

        {(shipmentId || bookingId) && (
          <View style={styles.toggleRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.toggleTitle}>Link to this trip</Text>
              <Text style={styles.toggleHint}>{bookingReference || 'Current shipment'}</Text>
            </View>
            <Switch value={linkTrip} onValueChange={setLinkTrip} trackColor={{ true: '#F37021' }} />
          </View>
        )}

        <Text style={styles.sectionTitle}>What happened?</Text>
        <View style={styles.categoriesGrid}>
          {types.map((type) => {
            const meta = TYPE_ICONS[type.key] || TYPE_ICONS.other;
            const selected = selectedType === type.key;
            return (
              <TouchableOpacity
                key={type.key}
                style={[styles.categoryCard, selected && { borderColor: meta.color, backgroundColor: '#fafafa' }]}
                onPress={() => chooseType(type)}
              >
                <View style={[styles.categoryIcon, { backgroundColor: `${meta.color}20` }]}>
                  <MaterialIcons name={meta.icon} size={22} color={meta.color} />
                </View>
                <Text style={[styles.categoryLabel, selected && { color: meta.color, fontWeight: '600' }]}>{type.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <Text style={styles.sectionTitle}>How serious is it?</Text>
        <View style={styles.chipRow}>
          {SEVERITIES.map((item) => (
            <TouchableOpacity
              key={item.key}
              style={[styles.chip, severity === item.key && { backgroundColor: item.color, borderColor: item.color }]}
              onPress={() => setSeverity(item.key)}
            >
              <Text style={[styles.chipText, severity === item.key && styles.chipTextActive]}>{item.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {typeInfo?.questions?.length > 0 && (
          <>
            <Text style={styles.sectionTitle}>A few questions</Text>
            {typeInfo.questions.map((question, index) => (
              <View key={question} style={styles.questionBlock}>
                <Text style={styles.questionText}>{question}</Text>
                <TextInput
                  style={styles.input}
                  value={answers[index] || ''}
                  onChangeText={(text) => setAnswers(current => ({ ...current, [index]: text }))}
                  placeholder="Your answer (optional)"
                  maxLength={500}
                />
              </View>
            ))}
          </>
        )}

        <Text style={styles.sectionTitle}>Describe what happened</Text>
        <TextInput
          style={styles.textArea}
          placeholder="Where, when and what happened. Include any police case number."
          value={description}
          onChangeText={setDescription}
          multiline
          numberOfLines={6}
          textAlignVertical="top"
          maxLength={2000}
        />
        <Text style={styles.charCount}>{description.length}/2000 characters</Text>

        <Text style={styles.sectionTitle}>Photos</Text>
        <View style={styles.photoRow}>
          {photos.map((photo) => (
            <View key={photo.url} style={styles.photoWrap}>
              <Image source={{ uri: photo.uri }} style={styles.photo} />
              <TouchableOpacity style={styles.photoRemove} onPress={() => removePhoto(photo.url)}>
                <MaterialIcons name="close" size={14} color="white" />
              </TouchableOpacity>
            </View>
          ))}
          {uploading && (
            <View style={[styles.photo, styles.photoPlaceholder]}>
              <ActivityIndicator color="#F37021" />
            </View>
          )}
        </View>
        <View style={styles.chipRow}>
          <TouchableOpacity style={styles.photoButton} onPress={() => addPhoto(true)} disabled={uploading}>
            <MaterialIcons name="photo-camera" size={18} color="#0C2D48" />
            <Text style={styles.photoButtonText}>Take photo</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.photoButton} onPress={() => addPhoto(false)} disabled={uploading}>
            <MaterialIcons name="photo-library" size={18} color="#0C2D48" />
            <Text style={styles.photoButtonText}>From gallery</Text>
          </TouchableOpacity>
        </View>

        <Text style={styles.sectionTitle}>Location and time</Text>
        <View style={styles.locationCard}>
          <MaterialIcons name="place" size={20} color="#0C2D48" />
          <View style={{ flex: 1 }}>
            {locating ? (
              <Text style={styles.locationText}>Finding your location...</Text>
            ) : location ? (
              <Text style={styles.locationText}>
                {location.address || `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}`}
              </Text>
            ) : (
              <Text style={styles.locationText}>Location unavailable. Mention where it happened in the description.</Text>
            )}
            <Text style={styles.toggleHint}>Recorded {occurredAt.toLocaleString()}</Text>
          </View>
          <TouchableOpacity onPress={captureLocation} disabled={locating}>
            <MaterialIcons name="refresh" size={20} color="#F37021" />
          </TouchableOpacity>
        </View>

        <View style={styles.toggleRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.toggleTitle}>Report anonymously</Text>
            <Text style={styles.toggleHint}>Your name is hidden from the driver, transporter or shipper. The Palmtrent safety team can still see it so they can follow up.</Text>
          </View>
          <Switch value={anonymous} onValueChange={setAnonymous} trackColor={{ true: '#F37021' }} />
        </View>
      </ScrollView>

      <View style={styles.bottomActions}>
        <TouchableOpacity
          style={[styles.submitButton, (submitting || uploading) && styles.submitButtonDisabled]}
          onPress={handleSubmit}
          disabled={submitting || uploading}
        >
          {submitting ? (
            <ActivityIndicator color="white" />
          ) : (
            <>
              <MaterialIcons name="send" size={20} color="white" />
              <Text style={styles.submitButtonText}>Send report</Text>
            </>
          )}
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  header: {
    backgroundColor: '#0C2D48',
    flexDirection: 'row',
    alignItems: 'center',
    padding: 16,
    gap: 16
  },
  backButton: { padding: 4 },
  headerAction: { marginLeft: 'auto', padding: 4 },
  headerTitle: { color: 'white', fontSize: 18, fontWeight: 'bold', flexShrink: 1 },
  scrollView: { flex: 1 },
  content: { padding: 16, paddingBottom: 32 },
  emergencyBanner: {
    backgroundColor: '#fef2f2',
    borderColor: '#fecaca',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 20
  },
  emergencyText: { flex: 1, color: '#991b1b', fontSize: 13, lineHeight: 18 },
  sectionTitle: { fontSize: 16, fontWeight: '600', color: '#1f2937', marginBottom: 12, marginTop: 4 },
  categoriesGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 20 },
  categoryCard: {
    width: '48%',
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 12,
    alignItems: 'center',
    borderWidth: 2,
    borderColor: '#e5e7eb'
  },
  categoryIcon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  categoryLabel: { fontSize: 13, color: '#374151', textAlign: 'center' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 20 },
  chip: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 18, paddingHorizontal: 14, paddingVertical: 8, backgroundColor: 'white' },
  chipText: { color: '#374151', fontSize: 14 },
  chipTextActive: { color: 'white', fontWeight: '600' },
  questionBlock: { marginBottom: 12 },
  questionText: { fontSize: 14, color: '#374151', marginBottom: 6 },
  input: {
    backgroundColor: 'white',
    borderWidth: 1,
    borderColor: '#e5e7eb',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14
  },
  textArea: {
    backgroundColor: 'white',
    borderWidth: 1,
    borderColor: '#e5e7eb',
    borderRadius: 12,
    padding: 12,
    fontSize: 15,
    minHeight: 120
  },
  charCount: { fontSize: 12, color: '#9ca3af', textAlign: 'right', marginTop: 4, marginBottom: 16 },
  photoRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  photoWrap: { position: 'relative' },
  photo: { width: 72, height: 72, borderRadius: 8, backgroundColor: '#e5e7eb' },
  photoPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  photoRemove: {
    position: 'absolute',
    top: -6,
    right: -6,
    backgroundColor: '#ef4444',
    borderRadius: 10,
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center'
  },
  photoButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: 'white'
  },
  photoButtonText: { color: '#0C2D48', fontSize: 14, fontWeight: '500' },
  locationCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    marginBottom: 20
  },
  locationText: { fontSize: 14, color: '#1f2937' },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    marginBottom: 20
  },
  toggleTitle: { fontSize: 15, fontWeight: '600', color: '#1f2937' },
  toggleHint: { fontSize: 12, color: '#6b7280', marginTop: 2, lineHeight: 16 },
  bottomActions: { padding: 16, backgroundColor: 'white', borderTopWidth: 1, borderTopColor: '#e5e7eb' },
  submitButton: {
    backgroundColor: '#F37021',
    borderRadius: 12,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 8
  },
  submitButtonDisabled: { opacity: 0.6 },
  submitButtonText: { color: 'white', fontSize: 16, fontWeight: '600' },
  secondaryButton: { paddingVertical: 14, alignItems: 'center' },
  secondaryButtonText: { color: '#0C2D48', fontSize: 15, fontWeight: '600' },
  confirmCard: {
    backgroundColor: 'white',
    borderRadius: 16,
    padding: 20,
    alignItems: 'center',
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#e5e7eb'
  },
  confirmTitle: { fontSize: 20, fontWeight: 'bold', color: '#1f2937', marginTop: 8 },
  confirmText: { fontSize: 14, color: '#4b5563', textAlign: 'center', marginTop: 8, lineHeight: 20 },
  confirmHint: { fontSize: 12, color: '#6b7280', textAlign: 'center', marginTop: 12 },
  referenceCard: { backgroundColor: '#f3f4f6', borderRadius: 10, padding: 12, marginTop: 12, alignItems: 'center' },
  referenceLabel: { fontSize: 12, color: '#6b7280' },
  referenceValue: { fontSize: 16, fontWeight: '700', color: '#0C2D48', marginTop: 2 },
  infoCard: {
    backgroundColor: '#eff6ff',
    borderRadius: 12,
    padding: 14,
    flexDirection: 'row',
    gap: 10,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#bfdbfe'
  },
  infoCardMuted: { backgroundColor: '#f9fafb', borderColor: '#e5e7eb' },
  infoText: { fontSize: 14, color: '#1e40af', lineHeight: 20 },
  infoTextMuted: { color: '#4b5563' },
  linkButton: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  linkButtonText: { color: '#1e40af', fontWeight: '700', fontSize: 14 }
});

export default ReportIncidentScreen;

// File an insurance claim on an insured booking (Insurance integration 5.3 B, step 5):
// what happened, when and where, itemised losses, photos, police report number for
// theft and a declaration. Palmtrent reviews the claim and sends it to the insurer,
// who decides and pays. Bookings without insurance go to the dispute desk instead.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, ScrollView, StyleSheet, StatusBar, ActivityIndicator,
  Alert, Image, TextInput, KeyboardAvoidingView, Platform
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import DateTimePicker from '@react-native-community/datetimepicker';
import * as ImagePicker from 'expo-image-picker';
import * as Location from 'expo-location';
import apiService from '../../services/apiService';
import { pickDocument, withCancelOption } from '../../utils/documentPicker';
import { formatMoney, formatDate } from './claimStatus';

const MAX_PHOTOS = 10;
const MAX_DOCUMENTS = 5;
// What each attached document is, as the insurer package labels it
const DOCUMENT_KINDS = [
  { key: 'invoice', label: 'Invoice' },
  { key: 'police_report', label: 'Police report' },
  { key: 'other', label: 'Other document' }
];
const documentKindLabel = (key) => DOCUMENT_KINDS.find((kind) => kind.key === key)?.label || 'Document';

const validCoordinates = (value) => {
  const latitude = Number(value?.latitude);
  const longitude = Number(value?.longitude);
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && !(latitude === 0 && longitude === 0)
    ? { latitude, longitude }
    : null;
};
const MIN_DESCRIPTION = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

const CLAIM_TYPES = [
  { key: 'damage', label: 'Damage', icon: 'broken-image', hint: 'The cargo was damaged (accident, handling, weather, loading or unloading).' },
  { key: 'partial_loss', label: 'Part lost', icon: 'remove-circle-outline', hint: 'Some of the cargo is missing or was not delivered.' },
  { key: 'loss', label: 'Lost', icon: 'inventory', hint: 'The whole load was lost or destroyed (for example by fire).' },
  { key: 'theft', label: 'Theft / hijacking', icon: 'security', hint: 'The cargo was stolen. Report it to the police first: the case number is required.' },
  { key: 'other', label: 'Other', icon: 'help-outline', hint: 'Something else the policy may cover. Explain it in the description.' }
];

// Same rule as the backend: cover runs from pickup to delivery
const CLAIMABLE_STATUSES = ['pickup_started', 'picked_up', 'in_progress', 'in_transit', 'arrived_delivery', 'delivered', 'completed', 'disputed'];

// Safety incident types (ReportIncident) that map onto claim types
const INCIDENT_TO_CLAIM = {
  cargo_damage: 'damage',
  theft_hijacking: 'theft',
  accident: 'damage'
};

const isInsured = (booking) => Boolean(booking?.insurance?.required || booking?.insurance?.selected);

// The most the claim can be for: the recorded cover, else the declared cargo value
const coverageLimitOf = (booking) => {
  const limit = [booking?.insurance?.coverage, booking?.cargoDetails?.value]
    .map(Number)
    .find((value) => Number.isFinite(value) && value > 0);
  return limit || 0;
};

const toNumber = (value) => {
  const cleaned = String(value ?? '').replace(/[^0-9.]/g, '');
  return cleaned ? Number(cleaned) : NaN;
};

const emptyItem = () => ({ key: `${Date.now()}-${Math.random()}`, name: '', quantity: '1', unitValue: '' });

const itemTotal = (item) => {
  const quantity = toNumber(item.quantity);
  const unitValue = toNumber(item.unitValue);
  return Number.isFinite(quantity) && Number.isFinite(unitValue) ? quantity * unitValue : 0;
};

const isBlankItem = (item) => !item.name.trim() && !String(item.unitValue).trim();

const Row = ({ label, value }) => (value || value === 0 ? (
  <View style={styles.row}>
    <Text style={styles.rowLabel}>{label}</Text>
    <Text style={styles.rowValue}>{value}</Text>
  </View>
) : null);

const FileInsuranceClaimScreen = ({ navigation, route }) => {
  const bookingId = route?.params?.bookingId;
  const prefill = route?.params?.prefill || {};

  const [booking, setBooking] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [claimType, setClaimType] = useState(INCIDENT_TO_CLAIM[prefill.incidentType] || (CLAIM_TYPES.some((t) => t.key === prefill.incidentType) ? prefill.incidentType : null));
  const [incidentDate, setIncidentDate] = useState(() => {
    const date = prefill.occurredAt ? new Date(prefill.occurredAt) : new Date();
    return Number.isNaN(date.getTime()) ? new Date() : date;
  });
  const [pickerMode, setPickerMode] = useState(null);
  const [location, setLocation] = useState(prefill.location || '');
  const [coordinates, setCoordinates] = useState(() => validCoordinates(prefill.coordinates));
  const [locating, setLocating] = useState(false);
  const [description, setDescription] = useState(prefill.description || '');
  const [items, setItems] = useState([emptyItem()]);
  const [claimedAmount, setClaimedAmount] = useState('');
  const [amountEdited, setAmountEdited] = useState(false);
  const [photos, setPhotos] = useState(() => (prefill.photos || [])
    .filter((photo) => photo?.uri)
    .slice(0, MAX_PHOTOS)
    .map((photo, index) => ({
      uri: photo.uri,
      fileName: photo.fileName || `incident-${index + 1}.jpg`,
      mimeType: photo.mimeType || 'image/jpeg'
    })));
  const [documents, setDocuments] = useState([]);
  const [policeReportNumber, setPoliceReportNumber] = useState(prefill.policeReportNumber || '');
  const [declared, setDeclared] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState('');
  const [errors, setErrors] = useState({});

  const load = useCallback(async () => {
    if (!bookingId) {
      setLoadError('No booking was selected for this claim.');
      setLoading(false);
      return;
    }
    try {
      setLoadError('');
      const response = await apiService.getBookingById(bookingId);
      setBooking(response?.data || null);
      if (!response?.data) setLoadError('This booking could not be found.');
    } catch (e) {
      setLoadError(e.message || 'Could not load this booking.');
    } finally {
      setLoading(false);
    }
  }, [bookingId]);

  useEffect(() => { load(); }, [load]);

  const coverageLimit = useMemo(() => coverageLimitOf(booking), [booking]);
  const itemsTotal = useMemo(() => items.reduce((sum, item) => sum + itemTotal(item), 0), [items]);

  // Until the claimant types their own amount, the claim follows the itemised total
  useEffect(() => {
    if (!amountEdited) setClaimedAmount(itemsTotal > 0 ? String(Math.round(itemsTotal * 100) / 100) : '');
  }, [itemsTotal, amountEdited]);

  const reportedLate = Date.now() - incidentDate.getTime() > DAY_MS;
  const typeInfo = CLAIM_TYPES.find((type) => type.key === claimType);

  const updateItem = (key, field, value) => {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, [field]: value } : item)));
  };
  const removeItem = (key) => setItems((current) => (current.length > 1 ? current.filter((item) => item.key !== key) : [emptyItem()]));

  const onPickerChange = (event, date) => {
    if (Platform.OS === 'android') setPickerMode(null);
    if (event?.type === 'dismissed' || !date) return;
    setIncidentDate((current) => {
      const next = new Date(current);
      if (pickerMode === 'time') {
        next.setHours(date.getHours(), date.getMinutes(), 0, 0);
      } else {
        next.setFullYear(date.getFullYear(), date.getMonth(), date.getDate());
      }
      return next;
    });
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
      setPhotos((current) => [...current, {
        uri: asset.uri,
        fileName: asset.fileName || `claim-${Date.now()}.jpg`,
        mimeType: asset.mimeType || 'image/jpeg'
      }].slice(0, MAX_PHOTOS));
      setErrors((current) => ({ ...current, photos: undefined }));
    } catch (e) {
      Alert.alert('Error', 'Could not open the camera or gallery.');
    }
  };

  const removePhoto = (uri) => setPhotos((current) => current.filter((photo) => photo.uri !== uri));

  const attachDocument = async (kind) => {
    try {
      const file = await pickDocument();
      if (!file) return;
      setDocuments((current) => [...current, { ...file, kind }].slice(0, MAX_DOCUMENTS));
    } catch (e) {
      Alert.alert('Document', e.message || 'Could not attach that file.');
    }
  };

  const chooseDocumentKind = () => {
    if (documents.length >= MAX_DOCUMENTS) {
      Alert.alert('Documents', `You can attach up to ${MAX_DOCUMENTS} documents.`);
      return;
    }
    Alert.alert('Attach a document', 'What is this document?', withCancelOption(
      DOCUMENT_KINDS.map((kind) => ({ text: kind.label, onPress: () => attachDocument(kind.key) }))
    ), { cancelable: true });
  };

  const removeDocument = (uri) => setDocuments((current) => current.filter((file) => file.uri !== uri));

  // Fill the location from the phone's GPS and keep the coordinates for the insurer
  const useCurrentLocation = async () => {
    try {
      setLocating(true);
      const permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status !== 'granted') {
        Alert.alert('Location', 'Allow location access to add where the incident happened, or type it in.');
        return;
      }
      const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      const point = validCoordinates(position?.coords);
      if (!point) throw new Error('No GPS position');
      setCoordinates(point);
      let address = '';
      try {
        const [place] = await Location.reverseGeocodeAsync(point);
        address = [place?.name, place?.street, place?.city || place?.subregion, place?.region]
          .filter(Boolean)
          .filter((part, index, parts) => parts.indexOf(part) === index)
          .join(', ');
      } catch (geocodeError) {
        // The coordinates are enough; the address is a convenience
      }
      setLocation(address || `${point.latitude.toFixed(5)}, ${point.longitude.toFixed(5)}`);
    } catch (e) {
      Alert.alert('Location', 'Could not get your position. Check that location is on, or type the place in.');
    } finally {
      setLocating(false);
    }
  };

  const validate = () => {
    const next = {};
    if (!claimType) next.claimType = 'Choose what happened.';
    if (incidentDate.getTime() > Date.now() + 10 * 60 * 1000) next.incidentDate = 'The incident cannot be in the future.';
    if (description.trim().length < MIN_DESCRIPTION) next.description = `Describe what happened (at least ${MIN_DESCRIPTION} characters).`;
    const filled = items.filter((item) => !isBlankItem(item));
    const badItem = filled.findIndex((item) => (
      !item.name.trim() ||
      !(toNumber(item.quantity) > 0) ||
      !Number.isFinite(toNumber(item.unitValue))
    ));
    if (badItem >= 0) next.items = `Item ${badItem + 1}: enter what it is, the quantity and its value.`;
    const amount = toNumber(claimedAmount);
    if (!(amount > 0)) {
      next.amount = 'Enter the amount you are claiming.';
    } else if (coverageLimit && amount > coverageLimit) {
      next.amount = `This is more than the insurance cover of ${formatMoney(coverageLimit)}.`;
    }
    if (claimType === 'theft' && !policeReportNumber.trim()) next.police = 'A police report (case) number is required for theft.';
    if (!photos.length) next.photos = 'Add at least one photo of the damage, the cargo or the scene.';
    if (!declared) next.declaration = 'Please confirm the declaration.';
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const submit = async () => {
    if (!validate()) {
      Alert.alert('Check your claim', 'Some details are missing or need fixing. They are marked in red.');
      return;
    }
    setSubmitting(true);
    try {
      // Upload photos as private claim evidence; keep what already uploaded so a
      // retry does not upload them twice.
      const uploaded = [];
      for (let index = 0; index < photos.length; index += 1) {
        const photo = photos[index];
        setProgress(`Uploading photo ${index + 1} of ${photos.length}…`);
        const stored = photo.stored || await apiService.uploadClaimFile(photo);
        if (!photo.stored) {
          setPhotos((current) => current.map((p) => (p.uri === photo.uri ? { ...p, stored } : p)));
        }
        uploaded.push(stored);
      }

      const uploadedDocuments = [];
      for (let index = 0; index < documents.length; index += 1) {
        const file = documents[index];
        setProgress(`Uploading document ${index + 1} of ${documents.length}…`);
        const stored = file.stored || await apiService.uploadClaimFile(file);
        if (!file.stored) {
          setDocuments((current) => current.map((d) => (d.uri === file.uri ? { ...d, stored } : d)));
        }
        uploadedDocuments.push({ type: file.kind, name: stored.name, url: stored.url });
      }

      setProgress('Sending your claim…');
      const response = await apiService.createClaim(bookingId, {
        incidentType: claimType,
        incidentDescription: description.trim(),
        incidentDate: incidentDate.toISOString(),
        locationDescription: location.trim() || undefined,
        locationCoordinates: coordinates || undefined,
        itemsAffected: items.filter((item) => !isBlankItem(item)).map((item) => ({
          name: item.name.trim(),
          quantity: toNumber(item.quantity),
          unitValue: toNumber(item.unitValue)
        })),
        claimedValue: toNumber(claimedAmount),
        policeReportNumber: policeReportNumber.trim() || undefined,
        documents: [
          ...uploaded.map((file) => ({ type: 'photo_damage', name: file.name, url: file.url })),
          ...uploadedDocuments
        ],
        declarationAccepted: true,
        safetyReportId: prefill.safetyReportId,
        submit: true
      });

      const claimId = response?.data?.claimId;
      if (!claimId) throw new Error(response?.message || 'The claim could not be filed.');
      navigation.replace('ClaimDetail', { claimId });
    } catch (e) {
      const message = e.message || 'Your claim could not be sent. Please try again.';
      if (/already been filed/i.test(message)) {
        Alert.alert('Claim already filed', 'You already have an insurance claim on this booking. You can follow it and add information there.', [
          { text: 'View my claims', onPress: () => navigation.replace('MyClaims', { bookingId, filter: 'insurance' }) },
          { text: 'Close', style: 'cancel' }
        ]);
      } else {
        Alert.alert('Claim not sent', message);
      }
    } finally {
      setSubmitting(false);
      setProgress('');
    }
  };

  const header = (
    <View style={styles.header}>
      <TouchableOpacity onPress={() => navigation.goBack()} accessibilityLabel="Back" disabled={submitting}>
        <MaterialIcons name="arrow-back" size={24} color="#fff" />
      </TouchableOpacity>
      <Text style={styles.headerTitle}>File insurance claim</Text>
      <View style={{ width: 24 }} />
    </View>
  );

  const shell = (children) => (
    <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      {header}
      {children}
    </SafeAreaView>
  );

  if (loading) {
    return shell(<View style={styles.center}><ActivityIndicator size="large" color="#0C2D48" /></View>);
  }

  if (loadError || !booking) {
    return shell(
      <View style={styles.messageWrap}>
        <MaterialIcons name="cloud-off" size={48} color="#94a3b8" />
        <Text style={styles.messageTitle}>Could not load the booking</Text>
        <Text style={styles.messageText}>{loadError || 'This booking could not be found.'}</Text>
        {bookingId ? (
          <TouchableOpacity style={styles.primaryBtn} onPress={() => { setLoading(true); load(); }}>
            <Text style={styles.primaryBtnText}>Try again</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  }

  const reference = booking.bookingReference || String(booking._id || '').slice(-8).toUpperCase();

  if (!isInsured(booking)) {
    return shell(
      <ScrollView contentContainerStyle={styles.messageWrap}>
        <MaterialIcons name="info-outline" size={52} color="#94a3b8" />
        <Text style={styles.messageTitle}>This booking is not insured</Text>
        <Text style={styles.messageText}>
          No cargo insurance was added to booking {reference}, so there is no insurer to claim from.
          You can still raise a dispute: the Palmtrent dispute desk reviews it and the job payment is held until it is settled.
        </Text>
        <TouchableOpacity style={styles.primaryBtn} onPress={() => navigation.replace('Dispute', { bookingId })}>
          <MaterialIcons name="gavel" size={18} color="#fff" />
          <Text style={styles.primaryBtnText}>Raise a dispute</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.secondaryBtn} onPress={() => navigation.goBack()}>
          <Text style={styles.secondaryBtnText}>Back</Text>
        </TouchableOpacity>
      </ScrollView>
    );
  }

  if (!CLAIMABLE_STATUSES.includes(booking.status)) {
    return shell(
      <View style={styles.messageWrap}>
        <MaterialIcons name="schedule" size={48} color="#94a3b8" />
        <Text style={styles.messageTitle}>Cover has not started yet</Text>
        <Text style={styles.messageText}>
          Insurance on booking {reference} covers the cargo from pickup until delivery. You can file a claim once the cargo has been collected.
        </Text>
        <TouchableOpacity style={styles.secondaryBtn} onPress={() => navigation.goBack()}>
          <Text style={styles.secondaryBtnText}>Back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const insurance = booking.insurance || {};

  return shell(
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {/* Policy */}
        <View style={styles.card}>
          <View style={styles.cardHead}>
            <MaterialIcons name="shield" size={20} color="#6d28d9" />
            <Text style={styles.cardTitle}>Your cover</Text>
          </View>
          <Row label="Booking" value={reference} />
          <Row label="Insurer" value={insurance.providerName || insurance.provider} />
          <Row label="Policy" value={insurance.policyNumber} />
          <Row label="Cargo" value={booking.cargoDetails?.description || booking.cargoDetails?.type} />
          <Row label="Declared cargo value" value={booking.cargoDetails?.value ? formatMoney(booking.cargoDetails.value) : ''} />
          <Row label="Insured up to" value={coverageLimit ? formatMoney(coverageLimit) : 'Set by the policy'} />
          <Text style={styles.note}>
            Palmtrent checks your claim and evidence, then sends it to the insurer. The insurer decides the amount and pays you directly.
            Clear-cut claims usually settle in 48–72 hours, complex ones in 5–7 days. Any policy excess is deducted by the insurer.
          </Text>
        </View>

        {prefill.safetyReportId || prefill.description ? (
          <View style={[styles.card, styles.prefillCard]}>
            <MaterialIcons name="info-outline" size={18} color="#1e40af" />
            <Text style={styles.prefillText}>Details from your incident report are filled in. Check them and add the items and amount.</Text>
          </View>
        ) : null}

        {/* What happened */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>What happened?</Text>
          <View style={styles.typeGrid}>
            {CLAIM_TYPES.map((type) => {
              const active = claimType === type.key;
              return (
                <TouchableOpacity
                  key={type.key}
                  style={[styles.typeChip, active && styles.typeChipActive]}
                  onPress={() => { setClaimType(type.key); setErrors((current) => ({ ...current, claimType: undefined })); }}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                >
                  <MaterialIcons name={type.icon} size={18} color={active ? '#fff' : '#0C2D48'} />
                  <Text style={[styles.typeText, active && styles.typeTextActive]}>{type.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
          {typeInfo ? <Text style={styles.hint}>{typeInfo.hint}</Text> : null}
          {errors.claimType ? <Text style={styles.error}>{errors.claimType}</Text> : null}
        </View>

        {/* When and where */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>When and where</Text>
          <View style={styles.dateRow}>
            <TouchableOpacity style={styles.dateBtn} onPress={() => setPickerMode('date')}>
              <MaterialIcons name="event" size={18} color="#0C2D48" />
              <Text style={styles.dateText}>{formatDate(incidentDate)}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.dateBtn} onPress={() => setPickerMode('time')}>
              <MaterialIcons name="schedule" size={18} color="#0C2D48" />
              <Text style={styles.dateText}>
                {incidentDate.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}
              </Text>
            </TouchableOpacity>
          </View>
          {pickerMode ? (
            <View>
              <DateTimePicker
                value={incidentDate}
                mode={pickerMode}
                maximumDate={pickerMode === 'date' ? new Date() : undefined}
                display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                onChange={onPickerChange}
              />
              {Platform.OS === 'ios' ? (
                <TouchableOpacity style={styles.pickerDone} onPress={() => setPickerMode(null)}>
                  <Text style={styles.pickerDoneText}>Done</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}
          {errors.incidentDate ? <Text style={styles.error}>{errors.incidentDate}</Text> : null}
          {reportedLate ? (
            <View style={styles.warnBox}>
              <MaterialIcons name="timer" size={18} color="#b45309" />
              <Text style={styles.warnText}>
                Incidents should be reported straight away. This one is more than 24 hours old, so the insurer may ask why it was reported late. File it now and explain any delay in the description.
              </Text>
            </View>
          ) : null}
          <Text style={styles.label}>Where did it happen?</Text>
          <TextInput
            style={styles.input}
            placeholder="Town, road or address (e.g. A5 near Kwekwe)"
            placeholderTextColor="#94a3b8"
            value={location}
            onChangeText={setLocation}
            maxLength={500}
          />
          <TouchableOpacity style={styles.gpsBtn} onPress={useCurrentLocation} disabled={locating || submitting}>
            {locating
              ? <ActivityIndicator size="small" color="#0C2D48" />
              : <MaterialIcons name="my-location" size={18} color="#0C2D48" />}
            <Text style={styles.photoBtnText}>{coordinates ? 'Update with my current location' : 'Use my current location'}</Text>
          </TouchableOpacity>
          {coordinates ? (
            <View style={styles.gpsRow}>
              <MaterialIcons name="place" size={16} color="#15803d" />
              <Text style={styles.gpsText}>GPS position attached ({coordinates.latitude.toFixed(4)}, {coordinates.longitude.toFixed(4)})</Text>
              <TouchableOpacity onPress={() => setCoordinates(null)} accessibilityLabel="Remove GPS position">
                <MaterialIcons name="close" size={16} color="#64748b" />
              </TouchableOpacity>
            </View>
          ) : null}
        </View>

        {/* Description */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Describe the incident</Text>
          <TextInput
            style={[styles.input, styles.multiline, errors.description && styles.inputError]}
            placeholder="What happened, how you found out, and the condition of the cargo"
            placeholderTextColor="#94a3b8"
            value={description}
            onChangeText={(text) => { setDescription(text); if (errors.description) setErrors((c) => ({ ...c, description: undefined })); }}
            multiline
            maxLength={4000}
          />
          <Text style={styles.counter}>{description.length}/4000</Text>
          {errors.description ? <Text style={styles.error}>{errors.description}</Text> : null}
        </View>

        {/* Items */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Damaged or lost items</Text>
          <Text style={styles.hint}>List each item with its value so the insurer can assess the loss.</Text>
          {items.map((item, index) => (
            <View key={item.key} style={styles.itemCard}>
              <View style={styles.itemHead}>
                <Text style={styles.itemTitle}>Item {index + 1}</Text>
                <TouchableOpacity onPress={() => removeItem(item.key)} accessibilityLabel={`Remove item ${index + 1}`}>
                  <MaterialIcons name="delete-outline" size={20} color="#64748b" />
                </TouchableOpacity>
              </View>
              <TextInput
                style={styles.input}
                placeholder="What is it? (e.g. Laptop, box of tiles)"
                placeholderTextColor="#94a3b8"
                value={item.name}
                onChangeText={(text) => updateItem(item.key, 'name', text)}
                maxLength={200}
              />
              <View style={styles.itemRow}>
                <View style={styles.itemField}>
                  <Text style={styles.smallLabel}>Quantity</Text>
                  <TextInput
                    style={styles.input}
                    keyboardType="numeric"
                    value={item.quantity}
                    onChangeText={(text) => updateItem(item.key, 'quantity', text)}
                    maxLength={8}
                  />
                </View>
                <View style={[styles.itemField, { flex: 1.4 }]}>
                  <Text style={styles.smallLabel}>Value each (USD)</Text>
                  <TextInput
                    style={styles.input}
                    keyboardType="decimal-pad"
                    placeholder="0.00"
                    placeholderTextColor="#94a3b8"
                    value={item.unitValue}
                    onChangeText={(text) => updateItem(item.key, 'unitValue', text)}
                    maxLength={12}
                  />
                </View>
              </View>
              {itemTotal(item) > 0 ? <Text style={styles.itemTotal}>Item total {formatMoney(itemTotal(item))}</Text> : null}
            </View>
          ))}
          <TouchableOpacity style={styles.addBtn} onPress={() => setItems((current) => [...current, emptyItem()])}>
            <MaterialIcons name="add" size={18} color="#0C2D48" />
            <Text style={styles.addText}>Add another item</Text>
          </TouchableOpacity>
          {itemsTotal > 0 ? <Row label="Items total" value={formatMoney(itemsTotal)} /> : null}
          {errors.items ? <Text style={styles.error}>{errors.items}</Text> : null}
        </View>

        {/* Amount */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Amount claimed (USD)</Text>
          <TextInput
            style={[styles.input, styles.amountInput, errors.amount && styles.inputError]}
            keyboardType="decimal-pad"
            placeholder="0.00"
            placeholderTextColor="#94a3b8"
            value={claimedAmount}
            onChangeText={(text) => { setClaimedAmount(text); setAmountEdited(true); if (errors.amount) setErrors((c) => ({ ...c, amount: undefined })); }}
            maxLength={14}
          />
          {coverageLimit ? <Text style={styles.hint}>You can claim up to {formatMoney(coverageLimit)}, the insured value of this load.</Text> : null}
          {amountEdited && itemsTotal > 0 && Math.abs(toNumber(claimedAmount) - itemsTotal) > 0.009 ? (
            <TouchableOpacity onPress={() => setAmountEdited(false)}>
              <Text style={styles.link}>Use the items total ({formatMoney(itemsTotal)})</Text>
            </TouchableOpacity>
          ) : null}
          {errors.amount ? <Text style={styles.error}>{errors.amount}</Text> : null}
        </View>

        {/* Police report */}
        <View style={[styles.card, claimType === 'theft' && styles.requiredCard]}>
          <Text style={styles.cardTitle}>Police report number{claimType === 'theft' ? ' (required)' : ' (if reported)'}</Text>
          <TextInput
            style={[styles.input, errors.police && styles.inputError]}
            placeholder="e.g. ZRP CR 123/12/26"
            placeholderTextColor="#94a3b8"
            value={policeReportNumber}
            onChangeText={(text) => { setPoliceReportNumber(text); if (errors.police) setErrors((c) => ({ ...c, police: undefined })); }}
            maxLength={100}
            autoCapitalize="characters"
          />
          {claimType === 'theft' ? <Text style={styles.hint}>Report thefts and hijackings to the police before claiming. Insurers do not accept theft claims without a case number.</Text> : null}
          {errors.police ? <Text style={styles.error}>{errors.police}</Text> : null}
        </View>

        {/* Photos */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Photos ({photos.length}/{MAX_PHOTOS})</Text>
          <Text style={styles.hint}>Photos of the damage, the cargo, packaging and the scene. Add invoices and other papers as documents below.</Text>
          {photos.length ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.thumbs}>
              {photos.map((photo) => (
                <View key={photo.uri} style={styles.thumbWrap}>
                  <Image source={{ uri: photo.uri }} style={styles.thumb} />
                  {!submitting && (
                    <TouchableOpacity style={styles.thumbRemove} onPress={() => removePhoto(photo.uri)} accessibilityLabel="Remove photo">
                      <MaterialIcons name="close" size={14} color="#fff" />
                    </TouchableOpacity>
                  )}
                </View>
              ))}
            </ScrollView>
          ) : null}
          <View style={styles.photoActions}>
            <TouchableOpacity style={styles.photoBtn} onPress={() => addPhoto(true)} disabled={submitting}>
              <MaterialIcons name="photo-camera" size={18} color="#0C2D48" />
              <Text style={styles.photoBtnText}>Take photo</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.photoBtn} onPress={() => addPhoto(false)} disabled={submitting}>
              <MaterialIcons name="photo-library" size={18} color="#0C2D48" />
              <Text style={styles.photoBtnText}>Gallery</Text>
            </TouchableOpacity>
          </View>
          {errors.photos ? <Text style={styles.error}>{errors.photos}</Text> : null}
        </View>

        {/* Documents */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Documents ({documents.length}/{MAX_DOCUMENTS})</Text>
          <Text style={styles.hint}>Invoices, the police report or other papers as PDF files (or scans).</Text>
          {documents.map((file) => (
            <View key={file.uri} style={styles.docRow}>
              <MaterialIcons name="picture-as-pdf" size={22} color="#b91c1c" />
              <View style={{ flex: 1 }}>
                <Text style={styles.docName} numberOfLines={1}>{file.fileName}</Text>
                <Text style={styles.docKind}>{documentKindLabel(file.kind)}</Text>
              </View>
              {!submitting && (
                <TouchableOpacity onPress={() => removeDocument(file.uri)} accessibilityLabel="Remove document">
                  <MaterialIcons name="close" size={18} color="#64748b" />
                </TouchableOpacity>
              )}
            </View>
          ))}
          <TouchableOpacity style={[styles.photoBtn, styles.docBtn]} onPress={chooseDocumentKind} disabled={submitting}>
            <MaterialIcons name="attach-file" size={18} color="#0C2D48" />
            <Text style={styles.photoBtnText}>Attach PDF or document</Text>
          </TouchableOpacity>
        </View>

        {/* Declaration */}
        <TouchableOpacity
          style={[styles.card, styles.declaration, errors.declaration && styles.declarationError]}
          onPress={() => { setDeclared((value) => !value); setErrors((c) => ({ ...c, declaration: undefined })); }}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: declared }}
        >
          <MaterialIcons name={declared ? 'check-box' : 'check-box-outline-blank'} size={24} color={declared ? '#0C2D48' : '#64748b'} />
          <Text style={styles.declarationText}>
            I declare that the information and photos in this claim are true and complete. I understand that Palmtrent will share them, with the trip records, with the insurer, and that a false claim may be rejected and reported.
          </Text>
        </TouchableOpacity>
        {errors.declaration ? <Text style={[styles.error, { marginTop: -6, marginBottom: 10 }]}>{errors.declaration}</Text> : null}

        <TouchableOpacity style={[styles.submitBtn, submitting && { opacity: 0.7 }]} onPress={submit} disabled={submitting}>
          {submitting ? (
            <>
              <ActivityIndicator color="#fff" />
              <Text style={styles.submitText}>{progress || 'Sending…'}</Text>
            </>
          ) : (
            <>
              <MaterialIcons name="send" size={18} color="#fff" />
              <Text style={styles.submitText}>Submit claim</Text>
            </>
          )}
        </TouchableOpacity>
      </ScrollView>
    </KeyboardAvoidingView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f1f5f9' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#0C2D48', paddingHorizontal: 16, paddingVertical: 14 },
  headerTitle: { color: '#fff', fontSize: 18, fontWeight: '800', flex: 1, textAlign: 'center', marginHorizontal: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  messageWrap: { flexGrow: 1, alignItems: 'center', paddingTop: 60, paddingHorizontal: 24 },
  messageTitle: { fontSize: 17, fontWeight: '800', color: '#0f172a', marginTop: 12, textAlign: 'center' },
  messageText: { fontSize: 14, color: '#64748b', textAlign: 'center', marginTop: 8, lineHeight: 20 },
  primaryBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 20, backgroundColor: '#F37021', paddingHorizontal: 20, minHeight: 44, borderRadius: 12 },
  primaryBtnText: { color: '#fff', fontWeight: '800' },
  secondaryBtn: { marginTop: 12, paddingHorizontal: 20, minHeight: 44, justifyContent: 'center' },
  secondaryBtnText: { color: '#0C2D48', fontWeight: '800' },
  content: { padding: 16, paddingBottom: 40 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: '#e2e8f0' },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  cardTitle: { fontSize: 15, fontWeight: '800', color: '#0f172a', marginBottom: 10 },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  rowLabel: { color: '#64748b', fontSize: 13, marginRight: 12 },
  rowValue: { color: '#0f172a', fontSize: 13, fontWeight: '700', flexShrink: 1, textAlign: 'right' },
  note: { color: '#475569', fontSize: 12, lineHeight: 18, marginTop: 10 },
  prefillCard: { flexDirection: 'row', gap: 8, alignItems: 'flex-start', backgroundColor: '#eff6ff', borderColor: '#bfdbfe' },
  prefillText: { flex: 1, color: '#1e40af', fontSize: 13, lineHeight: 18 },
  typeGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  typeChip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, minHeight: 40, borderRadius: 999, borderWidth: 1, borderColor: '#cbd5e1', backgroundColor: '#fff' },
  typeChipActive: { backgroundColor: '#0C2D48', borderColor: '#0C2D48' },
  typeText: { color: '#0C2D48', fontWeight: '700', fontSize: 13 },
  typeTextActive: { color: '#fff' },
  hint: { color: '#64748b', fontSize: 12, lineHeight: 17, marginTop: 8 },
  error: { color: '#b91c1c', fontSize: 12, fontWeight: '700', marginTop: 6 },
  dateRow: { flexDirection: 'row', gap: 10 },
  dateBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 12, paddingHorizontal: 12, minHeight: 44, backgroundColor: '#f8fafc' },
  dateText: { color: '#0f172a', fontSize: 14, fontWeight: '700' },
  pickerDone: { alignSelf: 'flex-end', paddingHorizontal: 12, paddingVertical: 8 },
  pickerDoneText: { color: '#F37021', fontWeight: '800' },
  warnBox: { flexDirection: 'row', gap: 8, backgroundColor: '#fffbeb', borderRadius: 12, padding: 10, marginTop: 10 },
  warnText: { flex: 1, color: '#92400e', fontSize: 12, lineHeight: 17 },
  label: { fontSize: 13, fontWeight: '700', color: '#334155', marginTop: 14, marginBottom: 6 },
  smallLabel: { fontSize: 12, fontWeight: '700', color: '#64748b', marginBottom: 4, marginTop: 8 },
  input: { borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, color: '#0f172a', backgroundColor: '#f8fafc' },
  inputError: { borderColor: '#f87171' },
  multiline: { minHeight: 110, textAlignVertical: 'top' },
  counter: { alignSelf: 'flex-end', color: '#94a3b8', fontSize: 11, marginTop: 4 },
  itemCard: { borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 12, padding: 12, marginTop: 10 },
  itemHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  itemTitle: { fontSize: 13, fontWeight: '800', color: '#0C2D48' },
  itemRow: { flexDirection: 'row', gap: 10 },
  itemField: { flex: 1 },
  itemTotal: { color: '#334155', fontSize: 12, fontWeight: '700', marginTop: 8, textAlign: 'right' },
  addBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 44, borderRadius: 12, borderWidth: 1, borderStyle: 'dashed', borderColor: '#94a3b8', marginTop: 12, marginBottom: 6 },
  addText: { color: '#0C2D48', fontWeight: '800' },
  amountInput: { fontSize: 20, fontWeight: '800' },
  link: { color: '#F37021', fontWeight: '800', fontSize: 13, marginTop: 8 },
  requiredCard: { borderColor: '#fdba74', borderWidth: 1.5 },
  thumbs: { marginTop: 10 },
  thumbWrap: { marginRight: 8, paddingTop: 6 },
  thumb: { width: 72, height: 72, borderRadius: 10, backgroundColor: '#e2e8f0' },
  thumbRemove: { position: 'absolute', top: 0, right: -6, width: 22, height: 22, borderRadius: 11, backgroundColor: '#0f172a', alignItems: 'center', justifyContent: 'center' },
  photoActions: { flexDirection: 'row', gap: 10, marginTop: 12 },
  photoBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 44, borderRadius: 12, borderWidth: 1, borderColor: '#cbd5e1' },
  photoBtnText: { color: '#0C2D48', fontWeight: '800' },
  docBtn: { flex: 0, marginTop: 12 },
  docRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  docName: { color: '#0f172a', fontWeight: '700', fontSize: 13 },
  docKind: { color: '#64748b', fontSize: 12, marginTop: 2 },
  gpsBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 40, borderRadius: 12, borderWidth: 1, borderColor: '#cbd5e1', marginTop: 10 },
  gpsRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 },
  gpsText: { flex: 1, color: '#15803d', fontSize: 12, fontWeight: '600' },
  declaration: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  declarationError: { borderColor: '#f87171', borderWidth: 1.5 },
  declarationText: { flex: 1, color: '#334155', fontSize: 13, lineHeight: 19 },
  submitBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: '#F37021', minHeight: 52, borderRadius: 14, marginTop: 4 },
  submitText: { color: '#fff', fontWeight: '800', fontSize: 16 }
});

export default FileInsuranceClaimScreen;

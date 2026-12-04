import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { ArrowLeft, SquarePen } from 'lucide-react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { Loader } from '../components/ui.jsx';
import ProductStock from '../components/ProductStock.jsx';

// A product's stock per location and its history, read-only, for anyone with Products view (a Location
// Manager sees their own location only). Adjust shows to those with the Stock adjustments right.
export default function ProductStockView() {
  const { id } = useParams();
  const { can } = useAuth();
  const [product, setProduct] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setProduct(null);
    setError('');
    api.get(`/products/${id}`).then((r) => setProduct(r.data)).catch((e) => setError(e.message));
  }, [id]);

  if (error) return <p className="p-4 text-sm text-red-700" data-testid="product-stock-page-error">{error}</p>;
  if (!product) return <Loader className="h-64" />;
  const edit = product.matrix ? `/admin/matrix/edit/${product.matrix.id}` : `/admin/products/edit/${product.id}`;
  return (
    <div className="space-y-4">
      <div className="p-4 bg-white border border-gray-200 rounded-lg flex flex-wrap justify-between items-start gap-3" data-testid="product-stock-page">
        <div className="min-w-0">
          <Link to="/admin/products" className="inline-flex items-center gap-1 text-sm text-purple-600 font-medium mb-1">
            <ArrowLeft size={14} /> Products
          </Link>
          <h1 className="text-2xl font-bold text-gray-950 break-words">{product.name}</h1>
          <p className="text-sm text-gray-600">
            {[product.barcode && `Barcode ${product.barcode}`, product.category?.name, product.matrix && 'Matrix variant'].filter(Boolean).join(' · ') || '—'}
          </p>
        </div>
        {can('products', 'edit') && (
          <Link to={edit} className="flex items-center gap-1 px-3 py-1.5 text-sm font-medium rounded-md border border-gray-300 text-gray-700 hover:bg-gray-100">
            <SquarePen size={14} /> Edit
          </Link>
        )}
      </div>
      <ProductStock productId={product.id} />
    </div>
  );
}
